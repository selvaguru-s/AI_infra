"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@gateway/ui/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@gateway/ui/components/ui/tabs";

/** The first request, in three languages, with the gateway's real address filled in. The key is always read from GATEWAY_API_KEY, never shown. */
function snippets(base: string) {
  return {
    curl: `curl -X POST ${base}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $GATEWAY_API_KEY" \\
  -d '{
    "model": "gpt-5-mini",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`,
    python: `from openai import OpenAI
import os

client = OpenAI(base_url="${base}/v1", api_key=os.environ["GATEWAY_API_KEY"])
reply = client.chat.completions.create(
    model="gpt-5-mini",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(reply.choices[0].message.content)`,
    typescript: `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${base}/v1", apiKey: process.env.GATEWAY_API_KEY });
const reply = await client.chat.completions.create({
  model: "gpt-5-mini",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(reply.choices[0].message.content);`,
  } as const;
}

export function QuickStart({ baseUrl }: { baseUrl: string }) {
  const code = snippets(baseUrl);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const langs = [["curl", "cURL"], ["python", "Python"], ["typescript", "TypeScript"]] as const;
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); setState("copied"); } catch { setState("failed"); }
    setTimeout(() => setState("idle"), 2500);
  }
  return (
    <Tabs defaultValue="curl" className="gap-3">
      <TabsList aria-label="Language">{langs.map(([id, label]) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}</TabsList>
      {langs.map(([id, label]) => (
        <TabsContent key={id} value={id} className="flex flex-col gap-2">
          <pre tabIndex={0} aria-label={`${label} code`} className="max-h-64 overflow-auto rounded-lg border bg-secondary/40 p-3 text-[11px] leading-relaxed"><code>{code[id]}</code></pre>
          <div className="flex items-center gap-3">
            <Button size="sm" variant="outline" onClick={() => copy(code[id])} aria-label={`Copy code (${label})`}>{state === "copied" ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}Copy code</Button>
            <span role="status" className="text-sm text-muted-foreground">{state === "copied" ? "Copied." : state === "failed" ? "Could not copy: select the code and copy it by hand." : ""}</span>
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
}
