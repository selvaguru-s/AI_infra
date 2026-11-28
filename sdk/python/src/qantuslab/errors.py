"""Typed errors. Every error from the gateway becomes a GatewayError with the status, the gateway's error code, a message a person can read and the
request id, so a caller can `except BudgetExceeded` instead of reading a 402. The API key is never part of an error."""
from __future__ import annotations

from datetime import datetime
from typing import Mapping, Optional

# only these response headers are kept on an error: they carry no secrets
_SAFE = ("x-request-id", "retry-after", "x-gateway-limit-type", "x-gateway-budget-scope", "x-gateway-budget-period", "x-gateway-budget-resets-at",
         "x-gateway-budget-tag", "x-gateway-credit-available-usd", "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests")


class GatewayError(Exception):
    """Base class. `status` is the HTTP status (0 when no answer arrived), `code` the gateway's error code, `request_id` what to quote to support."""

    def __init__(self, message: str, *, status: int = 0, code: str = "", request_id: str = "", headers: Optional[Mapping[str, str]] = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.request_id = request_id
        self.headers = {k: v for k, v in (headers or {}).items() if k.lower() in _SAFE}

    def __str__(self) -> str:
        return self.message + (f" (request {self.request_id})" if self.request_id else "")


class ConnectionFailed(GatewayError):
    """The gateway could not be reached (network, DNS, timeout)."""


class AuthError(GatewayError):
    """401: the API key is missing, wrong, revoked or expired."""


class BadRequest(GatewayError):
    """400: the request itself is wrong (the message says what)."""


class AgentNotFound(BadRequest):
    """The agent named in `agent=` does not exist in this project."""


class NotFound(GatewayError):
    """404."""


class ModelNotFound(NotFound):
    pass


class PromptNotFound(NotFound):
    pass


class ModelNotAllowed(GatewayError):
    """403 model_not_allowed: this API key may not use that model."""


class Forbidden(GatewayError):
    """403 for another reason (for example the caller's IP address is not allowed)."""


class BudgetExceeded(GatewayError):
    """402: a spending limit was reached. `resets_at` says when it opens again."""

    def __init__(self, message: str, **kw):
        super().__init__(message, **kw)
        h = self.headers
        self.scope: str = h.get("x-gateway-budget-scope", "")
        self.period: str = h.get("x-gateway-budget-period", "")
        self.tag: str = h.get("x-gateway-budget-tag", "")
        self.resets_at: Optional[datetime] = _time(h.get("x-gateway-budget-resets-at"))


class NoCredit(GatewayError):
    """402: the organization has no prepaid credit left. `available_usd` is what remains."""

    def __init__(self, message: str, **kw):
        super().__init__(message, **kw)
        v = self.headers.get("x-gateway-credit-available-usd")
        self.available_usd: Optional[float] = float(v) if v not in (None, "") else None


class RateLimited(GatewayError):
    """429: too many requests. Wait `retry_after` seconds."""

    def __init__(self, message: str, **kw):
        super().__init__(message, **kw)
        v = self.headers.get("retry-after", "")
        self.retry_after: Optional[float] = float(v) if v.replace(".", "", 1).isdigit() else None
        self.limit_type: str = self.headers.get("x-gateway-limit-type", "")


class ServiceUnavailable(GatewayError):
    """5xx: the gateway or every model behind it failed. Retrying later usually works."""


def _time(v: Optional[str]) -> Optional[datetime]:
    if not v:
        return None
    try:
        return datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return None


def from_response(status: int, body: object, headers: Mapping[str, str]) -> GatewayError:
    """Turns a gateway error answer (status, JSON body, headers) into the matching exception."""
    h = {k.lower(): v for k, v in headers.items()}
    err = body.get("error") if isinstance(body, dict) else None
    if isinstance(err, dict):
        message, code = str(err.get("message") or ""), str(err.get("code") or "")
    else:
        message, code = (str(err) if err else ""), ""
    if not message:
        message = f"The gateway answered with an error (HTTP {status})."
    kw = dict(status=status, code=code, request_id=h.get("x-request-id", ""), headers=h)
    if status == 401:
        return AuthError(message, **kw)
    if status == 402:
        return NoCredit(message, **kw) if code == "insufficient_credits" else BudgetExceeded(message, **kw)
    if status == 403:
        return ModelNotAllowed(message, **kw) if code == "model_not_allowed" else Forbidden(message, **kw)
    if status == 404:
        return PromptNotFound(message, **kw) if code == "prompt_not_found" else ModelNotFound(message, **kw) if code == "model_not_found" else NotFound(message, **kw)
    if status == 429:
        return RateLimited(message, **kw)
    if status == 400:
        return AgentNotFound(message, **kw) if code == "agent_not_found" else BadRequest(message, **kw)
    if status >= 500:
        return ServiceUnavailable(message, **kw)
    return GatewayError(message, **kw)
