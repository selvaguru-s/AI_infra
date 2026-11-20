"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@gateway/ui/components/ui/tabs";
import { CopyButton } from "@/components/models/copy-button";

/** Ready-to-run snippets for one model, in the shapes people actually use. */
export function CodeExamples({ model, baseUrl, embeddings }: { model: string; baseUrl: string; embeddings: boolean }) {
  const v1 = `${baseUrl.replace(/\/$/, "")}/v1`;
  const examples: [string, string][] = embeddings
    ? [
        ["cURL", `curl ${v1}/embeddings \\\n  -H "Authorization: Bearer $GATEWAY_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model": "${model}", "input": "The food was delicious"}'`],
        ["Python", `import os\nfrom openai import OpenAI\n\nclient = OpenAI(base_url="${v1}", api_key=os.environ["GATEWAY_API_KEY"])\nres = client.embeddings.create(model="${model}", input="The food was delicious")\nprint(len(res.data[0].embedding))`],
        ["TypeScript", `import OpenAI from "openai";\n\nconst client = new OpenAI({ baseURL: "${v1}", apiKey: process.env.GATEWAY_API_KEY });\nconst res = await client.embeddings.create({ model: "${model}", input: "The food was delicious" });\nconsole.log(res.data[0].embedding.length);`],
      ]
    : [
        ["cURL", `curl ${v1}/chat/completions \\\n  -H "Authorization: Bearer $GATEWAY_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "model": "${model}",\n    "messages": [{"role": "user", "content": "Hello!"}]\n  }'`],
        ["Python", `import os\nfrom openai import OpenAI\n\nclient = OpenAI(base_url="${v1}", api_key=os.environ["GATEWAY_API_KEY"])\nres = client.chat.completions.create(\n    model="${model}",\n    messages=[{"role": "user", "content": "Hello!"}],\n)\nprint(res.choices[0].message.content)`],
        ["TypeScript", `import OpenAI from "openai";\n\nconst client = new OpenAI({ baseURL: "${v1}", apiKey: process.env.GATEWAY_API_KEY });\nconst res = await client.chat.completions.create({\n  model: "${model}",\n  messages: [{ role: "user", content: "Hello!" }],\n});\nconsole.log(res.choices[0].message.content);`],
        ["Anthropic SDK", `import os\nimport anthropic\n\nclient = anthropic.Anthropic(base_url="${baseUrl.replace(/\/$/, "")}", api_key=os.environ["GATEWAY_API_KEY"])\nmsg = client.messages.create(\n    model="${model}",\n    max_tokens=1024,\n    messages=[{"role": "user", "content": "Hello!"}],\n)\nprint(msg.content[0].text)`],
      ];
  return (
    <Tabs defaultValue={examples[0][0]} className="gap-0">
      <TabsList className="mb-3">
        {examples.map(([name]) => (<TabsTrigger key={name} value={name}>{name}</TabsTrigger>))}
      </TabsList>
      {examples.map(([name, code]) => (
        <TabsContent key={name} value={name} className="relative">
          <div className="absolute top-2 right-2"><CopyButton text={code} label={`Copy ${name} example`} /></div>
          <pre tabIndex={0} className="overflow-x-auto rounded-xl border bg-secondary/50 p-4 pr-12 text-[13px] leading-relaxed">{code}</pre>
        </TabsContent>
      ))}
    </Tabs>
  );
}
