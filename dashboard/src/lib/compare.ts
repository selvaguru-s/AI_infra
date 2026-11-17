// Compare mode (module 3.6): client-safe helpers.

export const MIN_COMPARE = 2;
export const MAX_COMPARE = 4;

/** Python (OpenAI SDK pointed at the gateway) that sends the same request the Playground sent. */
export function copyAsCode(model: string, system: string, prompt: string, maxTokens: number, baseUrl = "https://YOUR-GATEWAY/v1"): string {
  const messages = [...(system.trim() ? [{ role: "system", content: system.trim() }] : []), { role: "user", content: prompt }];
  const lines = messages.map((m) => `        {"role": ${JSON.stringify(m.role)}, "content": ${JSON.stringify(m.content)}},`);
  return [
    "from openai import OpenAI",
    "",
    `client = OpenAI(base_url=${JSON.stringify(baseUrl)}, api_key="YOUR_GATEWAY_KEY")`,
    "resp = client.chat.completions.create(",
    `    model=${JSON.stringify(model)},`,
    "    messages=[",
    ...lines,
    "    ],",
    `    max_tokens=${Math.round(maxTokens) || 256},`,
    ")",
    "print(resp.choices[0].message.content)",
    "",
  ].join("\n");
}

/** USD with enough digits for sub-cent costs. */
export function costText(usd: number | undefined): string {
  if (usd === undefined) return "…";
  if (usd === 0) return "$0";
  return usd < 0.01 ? `$${usd.toFixed(6)}` : `$${usd.toFixed(4)}`;
}
