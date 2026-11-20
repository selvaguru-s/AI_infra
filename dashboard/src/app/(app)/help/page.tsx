import Link from "next/link";
import { GLOSSARY, PAGE_HELP } from "@/lib/help";
import { getContext } from "@/lib/data";
import { navFor } from "@/lib/roles";
import { PageHeader } from "@gateway/ui/components/page-header";

function feedbackSnippet(gw: string) {
  return `import os, httpx
from openai import OpenAI

client = OpenAI(base_url="${gw}/v1", api_key=os.environ["GATEWAY_API_KEY"])
raw = client.chat.completions.with_raw_response.create(
    model="gpt-5-mini", messages=[{"role": "user", "content": "Tag this ticket: my card was charged twice"}])
request_id = raw.headers["x-request-id"]

# later, when your user rates the answer ("up" or "down", or "score": 0.0-1.0)
httpx.post("${gw}/v1/feedback",
    headers={"Authorization": f"Bearer {os.environ['GATEWAY_API_KEY']}"},
    json={"request_id": request_id, "rating": "down", "comment": "wrong category"})`;
}

export default async function HelpPage() {
  const ctx = await getContext();
  const gw = (process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://localhost:8086").replace(/\/$/, "");
  const visible = new Set(navFor(ctx.role).map((n) => n.href));
  const pages = Object.entries(PAGE_HELP).filter(([href]) => visible.has(href));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-8">
      <PageHeader title="Help" description="What each page is for, and what the technical words mean. Only pages your role can open are listed." />
      <p className="rounded-lg border bg-secondary p-3 text-sm" data-testid="docs-link">
        Want the bigger picture? <Link href="/docs" className="link font-medium">Read the documentation</Link>: guides in plain words, and developer docs for the API.
      </p>
      <section aria-labelledby="pages-h">
        <h2 id="pages-h" className="mb-3 text-lg font-semibold">The pages</h2>
        <dl className="flex flex-col gap-3">
          {pages.map(([href, p]) => (
            <div key={href}><dt className="font-medium"><Link href={href} className="link">{p.title}</Link></dt><dd className="text-sm text-muted-foreground">{p.text}</dd></div>
          ))}
        </dl>
      </section>
      <section aria-labelledby="feedback-h" className="flex flex-col gap-2">
        <h2 id="feedback-h" className="text-lg font-semibold">Send feedback from your app</h2>
        <p className="text-sm text-muted-foreground">
          Every response has an <code>x-request-id</code> header. When your users press thumbs up or down, send it back with that id.
          Ratings appear on the request in Logs and per model in Usage. Sending again for the same request replaces your earlier rating.
        </p>
        <pre tabIndex={0} aria-label="Feedback example" className="overflow-x-auto rounded-lg border bg-secondary/50 p-3 text-xs">{feedbackSnippet(gw)}</pre>
      </section>
      <section aria-labelledby="words-h">
        <h2 id="words-h" className="mb-3 text-lg font-semibold">Words you will see</h2>
        <dl className="flex flex-col gap-3">
          {Object.values(GLOSSARY).sort((a, b) => a.term.localeCompare(b.term)).map((g) => (
            <div key={g.term}><dt className="font-medium">{g.term}</dt><dd className="text-sm text-muted-foreground">{g.meaning}</dd></div>
          ))}
        </dl>
      </section>
    </div>
  );
}
