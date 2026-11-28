// "Use in your code" (I1): ready-to-copy snippets for the gateway features that need something in the caller's code.
// Pure and client-safe. Every snippet uses the OFFICIAL OpenAI SDK (Python, TypeScript) or plain curl; the key is always read from the
// environment (GATEWAY_API_KEY), never written into a snippet. Names and values are escaped for the language they appear in.

export type Lang = "python" | "typescript" | "curl" | "sdk";
export const LANGS: { id: Lang; label: string }[] = [{ id: "python", label: "Python" }, { id: "typescript", label: "TypeScript" }, { id: "curl", label: "curl" }];
/** Our own Python package (sdk/python, name "qantuslab"). Its snippets are generated and tested, but the tab stays hidden until the package is published:
 *  showing an import people cannot install would only confuse them. Flip this when it is on PyPI. */
export const SDK_PUBLISHED = false;
export const SDK_LANG: { id: Lang; label: string } = { id: "sdk", label: "qantuslab (Python)" };
/** The tabs the boxes show. */
export const visibleLangs = (): { id: Lang; label: string }[] => (SDK_PUBLISHED ? [...LANGS, SDK_LANG] : LANGS);

export type Goal = "cost" | "balanced" | "quality" | "speed";
export type SnippetKind = "agent" | "prompt" | "auto" | "tags" | "feedback";

export type SnippetOpts = {
  baseUrl: string;                 // the gateway address, without /v1
  model?: string;                  // a model name for the examples that need one
  agent?: string;                  // agent name (kind "agent")
  prompt?: { slug: string; label?: string; version?: number; variables?: string[] };   // kind "prompt"
  goal?: Goal;                     // kind "auto"
  tags?: Record<string, string>;   // kind "tags"
};

export const DEFAULT_MODEL = "gpt-5-mini";
const QUESTION = "Hello";

/** Where each kind is explained in the public docs. */
export const DOCS_LINK: Record<SnippetKind, { href: string; label: string }> = {
  agent: { href: "/docs/developers/model-selection", label: "Choosing models in code" },
  prompt: { href: "/docs/developers/feedback-and-prompts", label: "Stored prompts in code" },
  auto: { href: "/docs/developers/auto-routing", label: "Automatic model choice in code" },
  tags: { href: "/docs/developers/headers", label: "All request headers" },
  feedback: { href: "/docs/developers/feedback-and-prompts", label: "Sending feedback" },
};

const root = (u: string) => u.replace(/\/+$/, "");
/** A string literal valid in Python and TypeScript (JSON string syntax). */
const lit = (s: string) => JSON.stringify(s);
/** Single-quote a value for a POSIX shell. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** Compact JSON for the curl body. */
const body = (o: unknown) => JSON.stringify(o);
/** "customer=acme,feature=chat": the x-gateway-tags header value. */
export function tagsHeader(tags: Record<string, string>): string {
  return Object.entries(tags).map(([k, v]) => `${k}=${v.replace(/,/g, " ")}`).join(",");
}
/** The x-gateway-prompt header form: slug, slug@label or slug@3. */
export function promptHeader(p: NonNullable<SnippetOpts["prompt"]>): string {
  return p.version ? `${p.slug}@${p.version}` : p.label ? `${p.slug}@${p.label}` : p.slug;
}
/** The value filled in for each prompt variable in an example. */
const exampleValue = (name: string) => `your ${name}`;

function pyHead(o: SnippetOpts): string {
  return `import os\nfrom openai import OpenAI\n\nclient = OpenAI(base_url=${lit(root(o.baseUrl) + "/v1")}, api_key=os.environ["GATEWAY_API_KEY"])`;
}
function tsHead(o: SnippetOpts): string {
  return `import OpenAI from "openai";\n\nconst client = new OpenAI({ baseURL: ${lit(root(o.baseUrl) + "/v1")}, apiKey: process.env.GATEWAY_API_KEY });`;
}
const curlHead = (o: SnippetOpts, extraHeaders: string[], payload: unknown) =>
  [`curl ${sh(root(o.baseUrl) + "/v1/chat/completions")} \\`, `  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \\`, ...extraHeaders.map((h) => `  -H ${sh(h)} \\`), `  -d ${sh(body(payload))}`].join("\n");

const userMessage = [{ role: "user", content: QUESTION }];
const pyMessages = `[{"role": "user", "content": ${lit(QUESTION)}}]`;
const tsMessages = `[{ role: "user", content: ${lit(QUESTION)} }]`;

function agentSnippet(lang: Lang, o: SnippetOpts): string {
  const name = o.agent ?? "my-agent";
  const model = `@${name}`;
  if (lang === "python") return `${pyHead(o)}\nresp = client.chat.completions.create(\n    model=${lit(model)},  # "@" + the agent name: the agent decides which model answers\n    messages=${pyMessages},\n)\nprint(resp.choices[0].message.content)`;
  if (lang === "typescript") return `${tsHead(o)}\n\nconst resp = await client.chat.completions.create({\n  model: ${lit(model)}, // "@" + the agent name: the agent decides which model answers\n  messages: ${tsMessages},\n});\nconsole.log(resp.choices[0].message.content);`;
  return curlHead(o, [], { model, messages: userMessage });
}

function promptSnippet(lang: Lang, o: SnippetOpts): string {
  const p = o.prompt ?? { slug: "my-prompt" };
  const model = o.model ?? DEFAULT_MODEL;
  const ref: Record<string, unknown> = { id: p.slug };
  if (p.version) ref.version = p.version; else ref.label = p.label ?? "production";
  const vars = Object.fromEntries((p.variables ?? []).map((v) => [v, exampleValue(v)]));
  if (p.variables && p.variables.length > 0) ref.variables = vars;
  const refPy = (n: number) => pyDict(ref, n), refTs = (n: number) => tsObject(ref, n);
  if (lang === "python") return `${pyHead(o)}\nresp = client.chat.completions.create(\n    model=${lit(model)},\n    messages=${pyMessages},  # added after the stored prompt's own messages\n    extra_body={"prompt": ${refPy(4)}},\n)\nprint(resp.choices[0].message.content)`;
  if (lang === "typescript") return `${tsHead(o)}\n\nconst resp = await client.chat.completions.create({\n  model: ${lit(model)},\n  messages: ${tsMessages}, // added after the stored prompt's own messages\n  // @ts-expect-error the gateway adds the "prompt" field to the OpenAI request\n  prompt: ${refTs(2)},\n});\nconsole.log(resp.choices[0].message.content);`;
  return curlHead(o, [], { model, messages: userMessage, prompt: ref });
}

function autoSnippet(lang: Lang, o: SnippetOpts): string {
  const goal = o.goal ?? "balanced";
  if (lang === "python") return `${pyHead(o)}\nresp = client.chat.completions.create(\n    model="auto",  # the gateway picks the model for each request\n    messages=${pyMessages},\n    extra_headers={"x-gateway-goal": ${lit(goal)}},  # cost, balanced, quality or speed (optional)\n)\nprint(resp.choices[0].message.content)\nprint(resp.model)  # which model answered`;
  if (lang === "typescript") return `${tsHead(o)}\n\nconst resp = await client.chat.completions.create(\n  { model: "auto", messages: ${tsMessages} }, // "auto": the gateway picks the model for each request\n  { headers: { "x-gateway-goal": ${lit(goal)} } }, // cost, balanced, quality or speed (optional)\n);\nconsole.log(resp.choices[0].message.content);\nconsole.log(resp.model); // which model answered`;
  return curlHead(o, [`x-gateway-goal: ${goal}`], { model: "auto", messages: userMessage });
}

function tagsSnippet(lang: Lang, o: SnippetOpts): string {
  const tags = o.tags ?? { customer: "acme", feature: "chat" };
  const model = o.model ?? DEFAULT_MODEL;
  const header = tagsHeader(tags);
  if (lang === "python") return `${pyHead(o)}\nresp = client.chat.completions.create(\n    model=${lit(model)},\n    messages=${pyMessages},\n    extra_headers={"x-gateway-tags": ${lit(header)}},  # shows up in Logs, Usage, budgets and dataset filters\n)\nprint(resp.choices[0].message.content)`;
  if (lang === "typescript") return `${tsHead(o)}\n\nconst resp = await client.chat.completions.create(\n  { model: ${lit(model)}, messages: ${tsMessages} },\n  { headers: { "x-gateway-tags": ${lit(header)} } }, // shows up in Logs, Usage, budgets and dataset filters\n);\nconsole.log(resp.choices[0].message.content);`;
  return curlHead(o, [`x-gateway-tags: ${header}`], { model, messages: userMessage });
}

function feedbackSnippet(lang: Lang, o: SnippetOpts): string {
  const model = o.model ?? DEFAULT_MODEL;
  const url = root(o.baseUrl);
  if (lang === "python") return `import os, httpx\nfrom openai import OpenAI\n\nclient = OpenAI(base_url=${lit(url + "/v1")}, api_key=os.environ["GATEWAY_API_KEY"])\nraw = client.chat.completions.with_raw_response.create(\n    model=${lit(model)}, messages=${pyMessages})\nrequest_id = raw.headers["x-request-id"]  # keep this with your answer\n\n# later, when your user rates the answer ("up" or "down", or "score": 0.0 to 1.0)\nhttpx.post(${lit(url + "/v1/feedback")},\n    headers={"Authorization": f"Bearer {os.environ['GATEWAY_API_KEY']}"},\n    json={"request_id": request_id, "rating": "down", "comment": "wrong category"})`;
  if (lang === "typescript") return `${tsHead(o)}\n\nconst { data, response } = await client.chat.completions.create(\n  { model: ${lit(model)}, messages: ${tsMessages} },\n).withResponse();\nconst requestId = response.headers.get("x-request-id"); // keep this with your answer\n\n// later, when your user rates the answer ("up" or "down", or "score": 0 to 1)\nawait fetch(${lit(url + "/v1/feedback")}, {\n  method: "POST",\n  headers: { Authorization: \`Bearer \${process.env.GATEWAY_API_KEY}\`, "Content-Type": "application/json" },\n  body: JSON.stringify({ request_id: requestId, rating: "down", comment: "wrong category" }),\n});`;
  return `# 1. send a request and keep the request id (-D - prints the response headers)\ncurl -s -D - -o /dev/null ${sh(url + "/v1/chat/completions")} \\\n  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \\\n  -d ${sh(body({ model, messages: userMessage }))} | grep -i '^x-request-id'\n\n# 2. later, send the rating for that request id\ncurl ${sh(url + "/v1/feedback")} \\\n  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \\\n  -d ${sh(body({ request_id: "req_PASTE_THE_ID_HERE", rating: "down", comment: "wrong category" }))}`;
}

/** The same feature with our own package: one import, and the answer carries the gateway's details. */
function sdkSnippet(kind: SnippetKind, o: SnippetOpts): string {
  const model = o.model ?? DEFAULT_MODEL;
  const head = `from qantuslab import Gateway\n\ngw = Gateway(base_url=${lit(root(o.baseUrl))})  # the key is read from GATEWAY_API_KEY`;
  const details = `print(answer.text)\nprint(answer.gateway.model_used, answer.gateway.cost_usd)  # which model answered, and what it cost`;
  switch (kind) {
    case "agent": return `${head}\nanswer = gw.chat(${lit(QUESTION)}, agent=${lit(o.agent ?? "my-agent")})  # the agent decides which model answers\n${details}`;
    case "prompt": {
      const p = o.prompt ?? { slug: "my-prompt" };
      const ref = p.version ? `${p.slug}@${p.version}` : `${p.slug}@${p.label ?? "production"}`;
      const vars = (p.variables ?? []).length > 0 ? `, variables=${pyDict(Object.fromEntries((p.variables ?? []).map((v) => [v, exampleValue(v)])), 0)}` : "";
      return `${head}\nanswer = gw.chat(${lit(QUESTION)}, prompt=${lit(ref)}${vars})  # your message is added after the stored prompt's own messages\n${details}`;
    }
    case "auto": return `${head}\nanswer = gw.chat(${lit(QUESTION)}, goal=${lit(o.goal ?? "balanced")})  # the gateway picks the model; goal: cost, balanced, quality or speed\n${details}`;
    case "tags": return `${head}\nanswer = gw.chat(${lit(QUESTION)}, model=${lit(model)}, tags=${pyDict(o.tags ?? { customer: "acme", feature: "chat" }, 0)})  # shows up in Logs, Usage, budgets and dataset filters\n${details}`;
    case "feedback": return `${head}\nanswer = gw.chat(${lit(QUESTION)}, model=${lit(model)})\n\n# later, when your user rates the answer\ngw.feedback(answer, good=False, comment="wrong category")  # good=True for a thumbs up, or score=0.0 to 1.0`;
  }
}

/** The copy-paste code for one gateway feature in one language. */
export function snippet(kind: SnippetKind, lang: Lang, opts: SnippetOpts): string {
  if (lang === "sdk") return sdkSnippet(kind, opts);
  switch (kind) {
    case "agent": return agentSnippet(lang, opts);
    case "prompt": return promptSnippet(lang, opts);
    case "auto": return autoSnippet(lang, opts);
    case "tags": return tagsSnippet(lang, opts);
    case "feedback": return feedbackSnippet(lang, opts);
  }
}

// ---- small literal printers for nested values (a Python dict, a TypeScript object), indented by `pad` spaces for the closing bracket
function pyDict(v: unknown, pad: number): string {
  if (v === null) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return lit(v);
  const inner = " ".repeat(pad + 4), end = " ".repeat(pad);
  const entries = Object.entries(v as Record<string, unknown>).map(([k, x]) => `${inner}${lit(k)}: ${pyDict(x, pad + 4)},`);
  return entries.length === 0 ? "{}" : `{\n${entries.join("\n")}\n${end}}`;
}
function tsObject(v: unknown, pad: number): string {
  if (v === null) return "null";
  if (typeof v === "string") return lit(v);
  if (typeof v !== "object") return String(v);
  const inner = " ".repeat(pad + 2), end = " ".repeat(pad);
  const entries = Object.entries(v as Record<string, unknown>).map(([k, x]) => `${inner}${/^[A-Za-z_$][\w$]*$/.test(k) ? k : lit(k)}: ${tsObject(x, pad + 2)},`);
  return entries.length === 0 ? "{}" : `{\n${entries.join("\n")}\n${end}}`;
}
