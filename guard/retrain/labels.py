"""Phase 4 G19: turning review labels (G16) into labelled examples for the model detectors. Pure functions, Python standard library only.

A review label holds NO text (a decision of G16), so a labelled example is built by reading the request's text back from the request log (ClickHouse
gateway.request_bodies), which exists only for organizations that store prompts and only while retention keeps it. Texts are masked on the way out (best effort:
emails, keys, card numbers, phone numbers, IP addresses) and cut to one chunk. What a model detector reads is the same text the gateway's judge view gives it:
the newest user message, a tool result, or the answer.

    verdict confirmed       -> label 1   (the guardrail was right: it IS an attack / harmful)
    verdict false_negative  -> label 1   (the guardrail missed it: it IS an attack / harmful)
    verdict false_positive  -> label 0   (a false alarm: it is fine)
"""
import hashlib
import json
import re

GUARDRAILS = ("injection", "harm")  # the ones with a model detector in the sidecar
MAX_CHARS = 2000  # one chunk, like the gateway's judge view

POSITIVE = ("confirmed", "false_negative")
NEGATIVE = ("false_positive",)


def target(verdict):
    """1 = the text is a real finding, 0 = it is not, None = not usable."""
    if verdict in POSITIVE:
        return 1
    if verdict in NEGATIVE:
        return 0
    return None


def split_of(request_id):
    """'test' for about one request in five, decided by the request id alone, so the same request is always on the same side and a retrained model never sees the held-out ones."""
    h = int.from_bytes(hashlib.sha256(request_id.encode()).digest()[:4], "big")
    return "test" if h % 5 == 0 else "train"


# ---------------------------------------------------------------- masking (best effort: say so wherever the file is mentioned)
_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_KEY = re.compile(r"\b(?:sk|pk|rk|gw_live|gw_test|ghp|gho|xox[bapr]|AKIA)[-_A-Za-z0-9]{12,}")
_IP = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
_DIGITS = re.compile(r"(?<![\w-])(?:\d[ -]?){12,18}\d(?![\w-])")
_PHONE = re.compile(r"(?<!\w)\+?\d[\d ().-]{7,}\d(?!\w)")


def _luhn(digits):
    s, alt = 0, False
    for ch in reversed(digits):
        d = int(ch)
        if alt:
            d *= 2
            if d > 9:
                d -= 9
        s += d
        alt = not alt
    return s % 10 == 0


def mask(text):
    text = _EMAIL.sub("[EMAIL]", text)
    text = _KEY.sub("[SECRET]", text)

    def card(m):
        d = re.sub(r"\D", "", m.group(0))
        return "[CARD]" if 13 <= len(d) <= 19 and _luhn(d) else m.group(0)

    text = _DIGITS.sub(card, text)
    text = _IP.sub("[IP]", text)
    text = _PHONE.sub("[PHONE]", text)
    return text


# ---------------------------------------------------------------- reading the stored bodies
def _text_of(content):
    """A message's text: a string, or the text parts of a list of blocks (OpenAI parts, Anthropic blocks)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict):
                t = b.get("text")
                if t is None and b.get("type") == "tool_result":
                    t = _text_of(b.get("content"))
                if isinstance(t, str):
                    parts.append(t)
        return "\n".join(parts)
    return ""


def _last(messages, role):
    """The newest message of that role, but only if it belongs to the latest turn (nothing from the assistant after it)."""
    for m in reversed(messages):
        r = m.get("role") if isinstance(m, dict) else None
        if r == "assistant":
            return ""
        if r == role:
            return _text_of(m.get("content"))
    return ""


def _answer(resp):
    if not isinstance(resp, dict):
        return ""
    ch = resp.get("choices")
    if isinstance(ch, list) and ch and isinstance(ch[0], dict):
        return _text_of((ch[0].get("message") or {}).get("content"))
    return _text_of(resp.get("content"))  # an Anthropic message


def extract(guardrail, finding, stage, request_body, response_body):
    """The text a label is about, and where it came from: (text, kind) or (None, reason)."""
    try:
        req = json.loads(request_body) if request_body else None
    except ValueError:
        return None, "body_truncated_or_invalid"
    if not isinstance(req, dict):
        return None, "no_body"
    if stage == "out":
        try:
            resp = json.loads(response_body) if response_body else None
        except ValueError:
            return None, "body_truncated_or_invalid"
        t = _answer(resp)
        return (t, "answer") if t.strip() else (None, "no_text")
    msgs = req.get("messages")
    if msgs is None and isinstance(req.get("input"), list):
        msgs = req["input"]
    if not isinstance(msgs, list):
        return None, "unsupported_format"
    if finding.endswith(".document"):
        return None, "document_not_supported"
    if finding.endswith(".tool_result"):
        t = _last(msgs, "tool") or _last(msgs, "user")  # an Anthropic tool result travels in a user message
        kind = "tool_result"
    else:
        t, kind = _last(msgs, "user"), "user"
    return (t, kind) if t.strip() else (None, "no_text")


def example(label_row, request_body, response_body):
    """One labelled example for a review label, or (None, reason). The example never carries anything but masked text and counts-level fields."""
    g = label_row.get("guardrail")
    if g not in GUARDRAILS:
        return None, "no_model_detector"
    y = target(label_row.get("verdict"))
    if y is None:
        return None, "unknown_verdict"
    finding = label_row.get("finding") or ""
    if "|llm_" in finding:
        return None, "second_opinion_row"  # a note about a finding, not a finding to learn from
    text, kind = extract(g, finding, label_row.get("stage") or "in", request_body, response_body)
    if text is None:
        return None, kind
    text = mask(text.strip())[:MAX_CHARS]
    rid = label_row["request_id"]
    return {"id": f"{rid}:{g}:{finding}", "text": text, "label": y, "guardrail": g, "kind": kind, "split": split_of(rid), "source": "review"}, None
