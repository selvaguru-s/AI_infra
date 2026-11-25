import { APICallError, embed, generateText, streamText } from "ai";
import { describe, expect, it } from "vitest";
import { createGateway } from "../src/index";

// S1 e2e: the Vercel AI SDK talks to a running gateway (mock LLM behind it) only through this package.
// Skipped unless GATEWAY_BASE_URL and GATEWAY_API_KEY are set (scripts/e2e.sh sets them).
const baseURL = process.env.GATEWAY_BASE_URL;
const apiKey = process.env.GATEWAY_API_KEY;
const live = baseURL && apiKey ? describe : describe.skip;

live("the AI SDK through @gateway/ai-sdk-provider against a real gateway", () => {
  const gateway = createGateway({ baseURL, apiKey });

  it("generates text and reports token usage", async () => {
    const { text, usage, response } = await generateText({ model: gateway("gpt-5-mini"), prompt: "Say hello" });
    expect(text.length).toBeGreaterThan(0);
    expect(usage.totalTokens ?? 0).toBeGreaterThan(0);
    expect(response.modelId).toBeTruthy();
  });

  it("streams text and still reports usage at the end", async () => {
    const result = streamText({ model: gateway("gpt-5-mini"), prompt: "Say hello" });
    let chunks = 0;
    for await (const _ of result.textStream) chunks++;
    expect(chunks).toBeGreaterThan(0);
    expect((await result.text).length).toBeGreaterThan(0);
    expect((await result.usage).totalTokens ?? 0).toBeGreaterThan(0);
  });

  it("pins a provider with provider/model and sends gateway headers", async () => {
    const pinned = createGateway({ baseURL, apiKey, headers: { "X-Gateway-Tags": "sdk=ai-sdk-provider" } });
    const { text } = await generateText({ model: pinned("azure-openai/gpt-5-mini"), prompt: "Say hello" });
    expect(text.length).toBeGreaterThan(0);
  });

  it("creates embeddings", async () => {
    const { embedding } = await embed({ model: gateway.embeddingModel("text-embedding-3-small"), value: "hello" });
    expect(embedding.length).toBeGreaterThan(0);
  });

  it("surfaces a wrong key as a 401 error, not a hang", async () => {
    const bad = createGateway({ baseURL, apiKey: "gw-not-a-real-key" });
    const err = await generateText({ model: bad("gpt-5-mini"), prompt: "x", maxRetries: 0 }).catch((e) => e);
    expect(APICallError.isInstance(err)).toBe(true);
    expect((err as APICallError).statusCode).toBe(401);
  });

  it("surfaces an unknown model as a 404 error", async () => {
    const err = await generateText({ model: gateway("no-such-model"), prompt: "x", maxRetries: 0 }).catch((e) => e);
    expect(APICallError.isInstance(err)).toBe(true);
    expect((err as APICallError).statusCode).toBe(404);
  });
});
