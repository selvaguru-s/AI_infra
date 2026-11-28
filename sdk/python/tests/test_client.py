"""Unit tests for qantuslab: no network. A fake HTTP transport plays the gateway and records what the SDK sent."""
import json
import os
import unittest
from datetime import timezone
from unittest import mock

import httpx

from qantuslab import (AgentNotFound, Answer, AuthError, BadRequest, BudgetExceeded, ConnectionFailed, Gateway, GatewayError, ModelNotAllowed, NoCredit,
                       PromptNotFound, RateLimited, ServiceUnavailable)

KEY = "gw_test_" + "ab12cd34" * 6
COMPLETION = {"id": "chatcmpl-1", "object": "chat.completion", "created": 1, "model": "gpt-5-mini",
              "choices": [{"index": 0, "message": {"role": "assistant", "content": "Hello there"}, "finish_reason": "stop"}],
              "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}}


class Fake:
    """Records requests; answers with `reply(request)` (a httpx.Response) or the default completion."""

    def __init__(self, reply=None):
        self.requests = []
        self.reply = reply

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.reply:
            r = self.reply(request)
            if isinstance(r, Exception):
                raise r
            return r
        return httpx.Response(200, json=COMPLETION, headers={"x-request-id": "req_abc123", "x-gateway-cost-usd": "0.000123", "x-gateway-cache": "miss",
                                                            "x-gateway-provider": "azure-openai", "x-model-used": "gpt-5-mini", "x-model-requested": "@bot"})

    @property
    def last(self) -> httpx.Request:
        return self.requests[-1]

    def body(self) -> dict:
        return json.loads(self.last.content)


def make(fake: Fake, **kw) -> Gateway:
    kw.setdefault("max_retries", 0)
    return Gateway(api_key=KEY, base_url="http://gw.test", http_client=httpx.Client(transport=httpx.MockTransport(fake)), **kw)


def error(status: int, code: str, message: str, headers=None) -> Fake:
    return Fake(lambda r: httpx.Response(status, json={"error": {"message": message, "type": "x", "param": None, "code": code}}, headers={"x-request-id": "req_err1", **(headers or {})}))


class ChatTests(unittest.TestCase):
    def test_text_and_the_gateways_details_from_the_headers(self):
        fake = Fake()
        a = make(fake).chat([{"role": "user", "content": "Hi"}], model="gpt-5-mini")
        self.assertIsInstance(a, Answer)
        self.assertEqual((a.text, str(a), a.id), ("Hello there", "Hello there", "req_abc123"))
        g = a.gateway
        self.assertEqual((g.cost_usd, g.cache, g.cache_hit, g.provider, g.model_used, g.model_requested), (0.000123, "miss", False, "azure-openai", "gpt-5-mini", "@bot"))
        self.assertEqual(a.usage.total_tokens, 5)
        self.assertEqual(fake.last.url.path, "/v1/chat/completions")
        self.assertEqual(fake.last.headers["authorization"], f"Bearer {KEY}")
        self.assertTrue(fake.last.headers["user-agent"].startswith("qantuslab-python/"))

    def test_missing_headers_are_none_or_empty_not_errors(self):
        a = make(Fake(lambda r: httpx.Response(200, json=COMPLETION))).chat("Hi", model="m")
        self.assertEqual((a.id, a.gateway.cost_usd, a.gateway.cache, a.gateway.prompt_version, a.gateway.warning), ("", None, "", None, ""))

    def test_a_plain_string_is_one_user_message(self):
        fake = Fake()
        make(fake).chat("Hi", model="gpt-5-mini")
        self.assertEqual(fake.body()["messages"], [{"role": "user", "content": "Hi"}])

    def test_other_openai_parameters_pass_through(self):
        fake = Fake()
        make(fake).chat("Hi", model="m", temperature=0.2, max_tokens=50)
        self.assertEqual((fake.body()["temperature"], fake.body()["max_tokens"]), (0.2, 50))

    def test_say_what_should_answer(self):
        with self.assertRaises(ValueError):
            make(Fake()).chat("Hi")

    def test_warning_header_is_kept(self):
        a = make(Fake(lambda r: httpx.Response(200, json=COMPLETION, headers={"x-gateway-warning": "empty answer"}))).chat("Hi", model="m")
        self.assertEqual(a.gateway.warning, "empty answer")
        self.assertIn("empty answer", repr(a))


class AgentPromptGoalTagTests(unittest.TestCase):
    def test_agent_alone_asks_for_at_name_without_a_header(self):
        fake = Fake()
        make(fake).chat("Hi", agent="support-bot")
        self.assertEqual(fake.body()["model"], "@support-bot")
        self.assertNotIn("x-agent", fake.last.headers)

    def test_agent_with_a_model_uses_the_header(self):
        fake = Fake()
        make(fake).chat("Hi", model="gpt-5-mini", agent="support-bot")
        self.assertEqual((fake.body()["model"], fake.last.headers["x-agent"]), ("gpt-5-mini", "support-bot"))

    def test_stored_prompt_by_label_with_variables_and_no_messages(self):
        fake = Fake()
        make(fake).chat(prompt="reply@production", variables={"customer": "Ana", "n": 3})
        b = fake.body()
        self.assertEqual(b["prompt"], {"id": "reply", "label": "production", "variables": {"customer": "Ana", "n": 3}})
        self.assertEqual((b["model"], b["messages"]), ("", []))     # an empty model means: the prompt's default model

    def test_stored_prompt_forms(self):
        for given, want in [("reply", {"id": "reply"}), ("reply@3", {"id": "reply", "version": 3}), ("reply@staging", {"id": "reply", "label": "staging"}),
                            ({"id": "reply", "version": 2, "junk": 1}, {"id": "reply", "version": 2})]:
            fake = Fake()
            make(fake).chat("Hi", prompt=given)
            self.assertEqual(fake.body()["prompt"], want, given)

    def test_prompt_mistakes_are_found_here(self):
        with self.assertRaises(ValueError):
            make(Fake()).chat("Hi", model="m", variables={"a": 1})          # variables without a prompt
        with self.assertRaises(ValueError):
            make(Fake()).chat("Hi", model="m", prompt="@production")        # no slug

    def test_goal_sets_the_header_and_chooses_auto(self):
        fake = Fake()
        make(fake).chat("Hi", goal="cost")
        self.assertEqual((fake.body()["model"], fake.last.headers["x-gateway-goal"]), ("auto", "cost"))
        with self.assertRaises(ValueError):
            make(Fake()).chat("Hi", goal="cheapest")

    def test_tags_default_and_per_call(self):
        fake = Fake()
        gw = make(fake, default_tags={"team": "support", "env": "prod"})
        gw.chat("Hi", model="m", tags={"customer": "acme", "env": "test"})
        parts = dict(p.split("=", 1) for p in fake.last.headers["x-gateway-tags"].split(","))
        self.assertEqual(parts, {"team": "support", "env": "test", "customer": "acme"})   # the call wins over the default

    def test_tag_mistakes_are_found_here_not_dropped_silently(self):
        gw = make(Fake())
        with self.assertRaises(ValueError):
            gw.chat("Hi", model="m", tags={"bad key": "x"})
        with self.assertRaises(ValueError):
            gw.chat("Hi", model="m", tags={"k": "x" * 101})
        with self.assertRaises(ValueError):
            gw.chat("Hi", model="m", tags={f"k{i}": "v" for i in range(11)})
        fake = Fake()
        make(fake).chat("Hi", model="m", tags={"note": "a,b"})
        self.assertEqual(fake.last.headers["x-gateway-tags"], "note=a b")

    def test_your_own_extra_headers_and_body_are_kept(self):
        fake = Fake()
        make(fake).chat("Hi", model="m", goal="speed", extra_headers={"x-mine": "1"}, extra_body={"custom": True})
        self.assertEqual((fake.last.headers["x-mine"], fake.last.headers["x-gateway-goal"], fake.body()["custom"]), ("1", "speed", True))


class StreamTests(unittest.TestCase):
    def test_text_pieces_and_details_known_at_once(self):
        def chunk(text, finish=None):
            return "data: " + json.dumps({"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "m", "choices": [{"index": 0, "delta": {"content": text}, "finish_reason": finish}]}) + "\n\n"
        body = chunk("Hel") + chunk("lo") + chunk(None, "stop") + "data: [DONE]\n\n"
        fake = Fake(lambda r: httpx.Response(200, content=body.encode(), headers={"content-type": "text/event-stream", "x-request-id": "req_s1", "x-gateway-cost-usd": "0.5"}))
        s = make(fake).chat("Hi", model="m", stream=True)
        self.assertEqual((s.id, s.gateway.cost_usd), ("req_s1", 0.5))        # before reading anything
        self.assertEqual(list(s), ["Hel", "lo"])
        self.assertEqual(s.text, "Hello")
        self.assertTrue(fake.body()["stream"])


class ErrorTests(unittest.TestCase):
    def raised(self, fake, **call):
        with self.assertRaises(GatewayError) as cm:
            make(fake).chat("Hi", **{"model": "m", **call})
        return cm.exception

    def test_401(self):
        e = self.raised(error(401, "invalid_api_key", "Invalid API key."))
        self.assertIsInstance(e, AuthError)
        self.assertEqual((e.status, e.code, e.request_id), (401, "invalid_api_key", "req_err1"))
        self.assertEqual(str(e), "Invalid API key. (request req_err1)")

    def test_budget_exceeded_says_which_budget_and_when_it_resets(self):
        e = self.raised(error(402, "budget_exceeded", "Monthly budget of $0.01 reached.", {"x-gateway-budget-scope": "key", "x-gateway-budget-period": "monthly",
                                                                                           "x-gateway-budget-resets-at": "2026-12-01T00:00:00Z", "x-gateway-budget-tag": "customer=acme"}))
        self.assertIsInstance(e, BudgetExceeded)
        self.assertEqual((e.scope, e.period, e.tag), ("key", "monthly", "customer=acme"))
        self.assertEqual((e.resets_at.year, e.resets_at.month, e.resets_at.day, e.resets_at.tzinfo), (2026, 12, 1, timezone.utc))

    def test_no_credit(self):
        e = self.raised(error(402, "insufficient_credits", "No credit left.", {"x-gateway-credit-available-usd": "0.004200"}))
        self.assertIsInstance(e, NoCredit)
        self.assertEqual(e.available_usd, 0.0042)

    def test_rate_limited_has_retry_after(self):
        e = self.raised(error(429, "rate_limit_exceeded", "Too many requests.", {"retry-after": "3", "x-gateway-limit-type": "requests"}))
        self.assertIsInstance(e, RateLimited)
        self.assertEqual((e.retry_after, e.limit_type), (3.0, "requests"))

    def test_model_not_allowed_prompt_not_found_agent_not_found(self):
        self.assertIsInstance(self.raised(error(403, "model_not_allowed", "No.")), ModelNotAllowed)
        self.assertIsInstance(self.raised(error(404, "prompt_not_found", "No such prompt.")), PromptNotFound)
        self.assertIsInstance(self.raised(error(400, "agent_not_found", "No such agent.")), AgentNotFound)
        self.assertIsInstance(self.raised(error(400, "invalid_request", "Bad.")), BadRequest)

    def test_server_trouble(self):
        self.assertIsInstance(self.raised(error(503, "no_provider_available", "No model is available.")), ServiceUnavailable)

    def test_unreachable_gateway(self):
        e = self.raised(Fake(lambda r: httpx.ConnectError("refused")))
        self.assertIsInstance(e, ConnectionFailed)
        self.assertIn("http://gw.test", str(e))

    def test_an_answer_that_is_not_json_still_gives_a_readable_error(self):
        e = self.raised(Fake(lambda r: httpx.Response(502, content=b"<html>bad gateway</html>")))
        self.assertIsInstance(e, ServiceUnavailable)
        self.assertIn("HTTP 502", str(e))

    def test_the_key_is_never_in_an_error_or_the_repr(self):
        e = self.raised(error(401, "invalid_api_key", "Invalid API key."))
        self.assertNotIn(KEY, str(e) + repr(e) + repr(e.headers))
        self.assertNotIn(KEY, repr(make(Fake())))
        self.assertIn("api_key=gw_test…", repr(make(Fake())))

    def test_only_safe_headers_are_kept_on_an_error(self):
        e = self.raised(error(429, "rate_limit_exceeded", "Slow down.", {"retry-after": "1", "set-cookie": "secret=1", "authorization": "Bearer x"}))
        self.assertEqual(set(e.headers), {"x-request-id", "retry-after"})

    def test_a_server_error_is_retried_by_default(self):
        calls = []
        def reply(r):
            calls.append(1)
            return httpx.Response(500, json={"error": {"message": "boom", "code": "x"}}) if len(calls) == 1 else httpx.Response(200, json=COMPLETION)
        gw = Gateway(api_key=KEY, base_url="http://gw.test", http_client=httpx.Client(transport=httpx.MockTransport(Fake(reply))))
        self.assertEqual(gw.chat("Hi", model="m").text, "Hello there")
        self.assertEqual(len(calls), 2)


class FeedbackAndInfoTests(unittest.TestCase):
    def test_feedback_for_an_answer_up_and_down(self):
        fake = Fake()
        gw = make(fake)
        a = gw.chat("Hi", model="m")
        fake.reply = lambda r: httpx.Response(200, json={"id": "fb1", "rating": 1})
        self.assertEqual(gw.feedback(a, good=True), {"id": "fb1", "rating": 1})
        self.assertEqual((fake.last.method, fake.last.url.path, fake.body()), ("POST", "/v1/feedback", {"request_id": "req_abc123", "rating": "up"}))
        gw.feedback(a, good=False, comment="wrong category", labels={"expected": "billing"})
        self.assertEqual(fake.body(), {"request_id": "req_abc123", "rating": "down", "comment": "wrong category", "labels": {"expected": "billing"}})
        gw.feedback("req_other", score=0.25)
        self.assertEqual(fake.body(), {"request_id": "req_other", "score": 0.25})

    def test_feedback_mistakes(self):
        gw = make(Fake())
        with self.assertRaises(ValueError):
            gw.feedback("req_x")
        with self.assertRaises(ValueError):
            gw.feedback(Answer(COMPLETION, __import__("qantuslab").GatewayInfo({})), good=True)    # no request id

    def test_feedback_errors_are_typed(self):
        with self.assertRaises(GatewayError) as cm:
            make(error(404, "request_not_found", "No such request.")).feedback("req_nope", good=True)
        self.assertEqual((cm.exception.status, cm.exception.code), (404, "request_not_found"))

    def test_whoami_and_models(self):
        fake = Fake(lambda r: httpx.Response(200, json={"data": [{"id": "gpt-5-mini"}, {"id": "gpt-5"}]}) if r.url.path == "/v1/models" else httpx.Response(200, json={"org_id": "o1"}))
        gw = make(fake)
        self.assertEqual(gw.models(), ["gpt-5-mini", "gpt-5"])
        self.assertEqual(gw.whoami(), {"org_id": "o1"})


class SetupTests(unittest.TestCase):
    def test_key_and_address_come_from_the_environment(self):
        with mock.patch.dict(os.environ, {"GATEWAY_API_KEY": KEY, "GATEWAY_URL": "http://env.test/v1/"}):
            gw = Gateway(http_client=httpx.Client(transport=httpx.MockTransport(Fake())))
            self.assertEqual(gw.chat("Hi", model="m").text, "Hello there")
            self.assertIn("http://env.test'", repr(gw))

    def test_missing_key_or_address_say_what_to_do(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(ValueError, "GATEWAY_API_KEY"):
                Gateway(base_url="http://x")
            with self.assertRaisesRegex(ValueError, "GATEWAY_URL"):
                Gateway(api_key=KEY)

    def test_address_with_or_without_v1_both_work(self):
        for url in ("http://gw.test", "http://gw.test/", "http://gw.test/v1", "http://gw.test/v1/"):
            fake = Fake()
            Gateway(api_key=KEY, base_url=url, http_client=httpx.Client(transport=httpx.MockTransport(fake)), max_retries=0).chat("Hi", model="m")
            self.assertEqual(str(fake.last.url), "http://gw.test/v1/chat/completions", url)

    def test_the_plain_openai_client_is_available(self):
        import openai
        self.assertIsInstance(make(Fake()).client, openai.OpenAI)


if __name__ == "__main__":
    unittest.main()
