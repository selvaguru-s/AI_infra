import { createOpenAICompatible, type OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";

/**
 * The AI Gateway provider for the Vercel AI SDK. It is deliberately thin: it points the AI SDK at the gateway's OpenAI-compatible
 * API (`<base URL>/v1`) and sends your API key as `Authorization: Bearer <key>`. Models, routing, caching, budgets and failover
 * all live in the gateway, so there is nothing else to configure here.
 *
 *   import { generateText } from "ai";
 *   import { createGateway } from "@gateway/ai-sdk-provider";
 *
 *   const gateway = createGateway({ apiKey: process.env.GATEWAY_API_KEY, baseURL: process.env.GATEWAY_BASE_URL });
 *   const { text } = await generateText({ model: gateway("gpt-5-mini"), prompt: "Hello!" });
 *
 * Keep the key on the server. It is a secret: anyone who has it can spend your credit.
 */
export type GatewayProvider = OpenAICompatibleProvider;

export interface GatewayProviderSettings {
  /** Your gateway API key. Defaults to the GATEWAY_API_KEY environment variable. */
  apiKey?: string;
  /** The gateway address, with or without the trailing /v1 (for example https://gateway.example.com). Defaults to GATEWAY_BASE_URL. */
  baseURL?: string;
  /** Extra headers on every request (for example X-Gateway-Tags or X-Gateway-Provider). */
  headers?: Record<string, string>;
  /** A custom fetch, for tests or proxies. */
  fetch?: typeof fetch;
  /** The provider name the AI SDK shows in logs and errors. Default "gateway". */
  name?: string;
  /** Allow use in a browser. Off by default because a key in browser code is public; use only with a key you accept to expose. */
  dangerouslyAllowBrowser?: boolean;
}

const env = (name: string): string | undefined => (typeof process !== "undefined" ? process.env?.[name] : undefined);

/** "https://host", "https://host/" and "https://host/v1/" all become "https://host/v1". */
export function normalizeBaseURL(raw: string): string {
  const base = raw.trim().replace(/\/+$/, "");
  return /\/v1$/.test(base) ? base : `${base}/v1`;
}

export function createGateway(settings: GatewayProviderSettings = {}): GatewayProvider {
  const inBrowser = typeof window !== "undefined" && typeof document !== "undefined";
  if (inBrowser && !settings.dangerouslyAllowBrowser) {
    throw new Error("The gateway API key is a secret and must stay on the server. Call the gateway from server code, or pass dangerouslyAllowBrowser: true if you accept that the key is public.");
  }
  const apiKey = settings.apiKey ?? env("GATEWAY_API_KEY");
  if (!apiKey) throw new Error("Missing gateway API key: pass apiKey or set the GATEWAY_API_KEY environment variable.");
  const baseURL = settings.baseURL ?? env("GATEWAY_BASE_URL");
  if (!baseURL) throw new Error("Missing gateway address: pass baseURL or set the GATEWAY_BASE_URL environment variable (for example https://gateway.example.com).");
  return createOpenAICompatible({
    name: settings.name ?? "gateway",
    baseURL: normalizeBaseURL(baseURL),
    apiKey,
    headers: settings.headers,
    fetch: settings.fetch,
    includeUsage: true, // streaming answers report token usage
  });
}
