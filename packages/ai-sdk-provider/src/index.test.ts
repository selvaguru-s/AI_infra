import { generateText, streamText, embed } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGateway, normalizeBaseURL } from "./index";

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

/** A fetch that records the request and answers like the gateway's OpenAI-compatible API. */
function fakeFetch(seen: Seen[], reply: (url: string) => Response): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    seen.push({ url, headers, body: JSON.parse(String(init?.body ?? "{}")) });
    return reply(url);
  }) as typeof fetch;
}
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const chatReply = () => json({ id: "c1", object: "chat.completion", created: 1, model: "gpt-5-mini", choices: [{ index: 0, message: { role: "assistant", content: "hello from the gateway" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } });

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("normalizeBaseURL", () => {
  it("accepts the host with or without a slash or /v1", () => {
    for (const raw of ["https://gw.example.com", "https://gw.example.com/", "https://gw.example.com/v1", "https://gw.example.com/v1/", "  https://gw.example.com/v1  "]) {
      expect(normalizeBaseURL(raw)).toBe("https://gw.example.com/v1");
    }
    expect(normalizeBaseURL("http://localhost:8086")).toBe("http://localhost:8086/v1");
  });
});

describe("createGateway", () => {
  it("sends chat requests to <base>/v1/chat/completions with the key as a Bearer token and the model id as given", async () => {
    const seen: Seen[] = [];
    const gateway = createGateway({ apiKey: "gw-key-1", baseURL: "https://gw.example.com", fetch: fakeFetch(seen, chatReply) });
    const { text, usage } = await generateText({ model: gateway("gpt-5-mini"), prompt: "Hello!" });
    expect(text).toBe("hello from the gateway");
    expect(usage.totalTokens).toBe(7);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://gw.example.com/v1/chat/completions");
    expect(seen[0].headers.authorization).toBe("Bearer gw-key-1");
    expect(seen[0].body.model).toBe("gpt-5-mini");
  });

  it("lets a model name pick a provider (azure-openai/gpt-5-mini) and passes extra headers through untouched", async () => {
    const seen: Seen[] = [];
    const gateway = createGateway({ apiKey: "k", baseURL: "https://gw.example.com/v1", headers: { "X-Gateway-Tags": "team=search" }, fetch: fakeFetch(seen, chatReply) });
    await generateText({ model: gateway("azure-openai/gpt-5-mini"), prompt: "x" });
    expect(seen[0].body.model).toBe("azure-openai/gpt-5-mini");
    expect(seen[0].headers["x-gateway-tags"]).toBe("team=search");
  });

  it("asks for token usage in streams and returns the streamed text", async () => {
    const seen: Seen[] = [];
    const sse = ["data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "Hi " }, finish_reason: null }] }),
      "data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "there" }, finish_reason: "stop" }] }),
      "data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }), "data: [DONE]", ""].join("\n\n");
    const gateway = createGateway({ apiKey: "k", baseURL: "https://gw.example.com", fetch: fakeFetch(seen, () => new Response(sse, { headers: { "content-type": "text/event-stream" } })) });
    const result = streamText({ model: gateway("gpt-5-mini"), prompt: "x" });
    expect(await result.text).toBe("Hi there");
    expect((seen[0].body.stream_options as { include_usage?: boolean }).include_usage).toBe(true);
  });

  it("serves embeddings from <base>/v1/embeddings", async () => {
    const seen: Seen[] = [];
    const gateway = createGateway({ apiKey: "k", baseURL: "https://gw.example.com", fetch: fakeFetch(seen, () => json({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }], model: "text-embedding-3-small", usage: { prompt_tokens: 2, total_tokens: 2 } })) });
    const { embedding } = await embed({ model: gateway.embeddingModel("text-embedding-3-small"), value: "hello" });
    expect(embedding).toEqual([0.1, 0.2, 0.3]);
    expect(seen[0].url).toBe("https://gw.example.com/v1/embeddings");
  });

  it("reads GATEWAY_API_KEY and GATEWAY_BASE_URL when nothing is passed, and explicit settings win", async () => {
    vi.stubEnv("GATEWAY_API_KEY", "env-key");
    vi.stubEnv("GATEWAY_BASE_URL", "https://env.example.com");
    const seen: Seen[] = [];
    await generateText({ model: createGateway({ fetch: fakeFetch(seen, chatReply) })("m"), prompt: "x" });
    expect(seen[0].url).toBe("https://env.example.com/v1/chat/completions");
    expect(seen[0].headers.authorization).toBe("Bearer env-key");
    await generateText({ model: createGateway({ apiKey: "own", baseURL: "https://own.example.com", fetch: fakeFetch(seen, chatReply) })("m"), prompt: "x" });
    expect(seen[1].url).toBe("https://own.example.com/v1/chat/completions");
    expect(seen[1].headers.authorization).toBe("Bearer own");
  });

  it("fails early, in plain words, when the key or the address is missing", () => {
    vi.stubEnv("GATEWAY_API_KEY", "");
    vi.stubEnv("GATEWAY_BASE_URL", "");
    expect(() => createGateway({ baseURL: "https://x" })).toThrow(/Missing gateway API key/);
    expect(() => createGateway({ apiKey: "k" })).toThrow(/Missing gateway address/);
  });

  it("refuses to run in a browser unless told to, so a key is not shipped to a page by accident", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {});
    expect(() => createGateway({ apiKey: "k", baseURL: "https://x" })).toThrow(/must stay on the server/);
    expect(() => createGateway({ apiKey: "k", baseURL: "https://x", dangerouslyAllowBrowser: true })).not.toThrow();
  });

  it("never puts the key anywhere but the Authorization header", async () => {
    const seen: Seen[] = [];
    const gateway = createGateway({ apiKey: "super-secret-key", baseURL: "https://gw.example.com", fetch: fakeFetch(seen, chatReply) });
    await generateText({ model: gateway("m"), prompt: "x" });
    expect(seen[0].url).not.toContain("super-secret-key");
    expect(JSON.stringify(seen[0].body)).not.toContain("super-secret-key");
    expect(Object.entries(seen[0].headers).filter(([, v]) => v.includes("super-secret-key")).map(([k]) => k)).toEqual(["authorization"]);
  });
});
