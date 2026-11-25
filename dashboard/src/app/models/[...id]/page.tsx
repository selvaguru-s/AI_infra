import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Check } from "lucide-react";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { CodeExamples } from "@/components/models/code-examples";
import { CopyButton } from "@/components/models/copy-button";
import { TableFrame, Tone } from "@gateway/ui/components/form";
import { CopyName } from "@/components/models/copy-name";
import { callableKind, kindLabel, retirementText, unitText } from "@/lib/models-list";
import { CAPABILITY_LABEL, fmtPrice, fmtTokens, idFromSegments, loadCatalog } from "@/lib/catalog";
import { MIN_REQUESTS, orgModelUsage, routeStats } from "@/lib/model-stats";

type Props = { params: Promise<{ id: string[] }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const id = idFromSegments((await params).id);
  return { title: `${id} | Models | AI Gateway` };
}

const href = (id: string) => `/models/${id.split("/").map(encodeURIComponent).join("/")}`;
const monthYear = (d: string | null) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "short", timeZone: "UTC" }) : "—");
const modalities = (xs: string[]) => xs.map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join(", ");
const date = (d: string | null) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : "—");

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="bg-background p-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-mono text-lg font-semibold">{value}</dd>
      {hint && <dd className="text-xs text-muted-foreground">{hint}</dd>}
    </div>
  );
}

function Section({ id, title, description, children }: { id: string; title: string; description?: string; children: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="flex scroll-mt-20 flex-col gap-4">
      <div>
        <h2 id={`${id}-h`} className="text-xl font-semibold tracking-tight">{title}</h2>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

export default async function ModelPage({ params }: Props) {
  const id = idFromSegments((await params).id);
  const catalog = await loadCatalog({ planned: true });
  const m = catalog.models.find((x) => x.id === id);
  if (!m) notFound();
  const [stats, usage] = await Promise.all([
    routeStats([m.id]),
    catalog.viewer.signedIn && catalog.viewer.orgId ? orgModelUsage(catalog.viewer.orgId, m.id) : Promise.resolve(null),
  ]);
  const capabilities = Object.keys(CAPABILITY_LABEL).filter((k) => m.capabilities[k]);
  const related = catalog.models.filter((x) => x.id !== m.id && x.vendor && x.vendor === m.vendor).slice(0, 6);
  const baseUrl = process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://localhost:8086";
  const embeddings = m.kind === "embeddings" || (!!m.capabilities.embeddings && !m.capabilities.chat);
  const servedKind = callableKind(m.kind);
  const deployedCount = m.routes.filter((r) => r.callable).length;
  const usable = servedKind && deployedCount > 0; // false: listed for information only
  const retire = retirementText(m.retiresAt, new Date());
  const unitModel = m.routes.some((r) => unitText(r));

  return (
    <div className="flex flex-col gap-12">
      <div className="flex flex-col gap-5">
        <Link href="/models" className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden />All models</Link>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {m.vendor && <Badge variant="outline">{m.vendor}</Badge>}
            {m.lifecycle === "preview" ? <Tone tone="warn">Preview</Tone> : <Badge variant="outline">Generally available</Badge>}
            {m.version && <Badge variant="outline" className="font-mono">Version {m.version}</Badge>}
            {m.kind !== "chat" && <Badge variant="outline">{kindLabel(m.kind)}</Badge>}
            {retire && <Badge variant="outline">{retire}</Badge>}
            {m.status === "deprecated" && <Badge variant="outline">Deprecated</Badge>}
            {m.ownedByOrg && <Badge variant="secondary">Your organization&apos;s model</Badge>}
          </div>
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{m.name}</h1>
          {m.description && <p className="max-w-3xl text-muted-foreground">{m.description}</p>}
          <div className="flex w-fit items-center gap-1 rounded-md border bg-secondary/50 py-0.5 pl-3 pr-1">
            <code className="text-sm" data-testid="model-id">{m.id}</code>
            <CopyButton text={m.id} label="Copy model ID" />
          </div>
        </div>
        {!usable && (
          <p role="note" className="max-w-3xl rounded-lg border border-[color:var(--warning)] p-3 text-sm">
            <b>{servedKind ? "Not deployed yet." : "Not available yet."}</b>{" "}
            {servedKind ? "This model is in the catalog, but no deployment serves it today, so a request for it fails. Its prices are shown for planning."
              : `${kindLabel(m.kind)} models are not available through the gateway yet. Its prices are shown for planning.`}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {usable && !embeddings && <Button asChild><Link href={`/playground?model=${encodeURIComponent(m.id)}`}>Try in Playground</Link></Button>}
          <Button asChild variant="outline"><Link href={catalog.viewer.signedIn ? "/keys" : "/login"}>{catalog.viewer.signedIn ? "Create an API key" : "Get an API key"}</Link></Button>
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border md:grid-cols-4">
        <Stat label="Context window" value={fmtTokens(m.context)} hint={m.maxInput ? `${fmtTokens(m.maxInput)} input · ${fmtTokens(m.maxOutput)} output` : "tokens"} />
        <Stat label="Max output" value={fmtTokens(m.maxOutput)} hint="tokens" />
        {unitModel ? (
          <Stat label="Price from" value={fmtPrice(m.routes.find((r) => r.callable)?.unitPrice ?? m.routes[0]?.unitPrice ?? null)} hint={`${unitText(m.routes.find((r) => r.callable) ?? m.routes[0])}${m.pricesVerified ? "" : " · not verified"}`} />
        ) : (<>
          <Stat label="Input from" value={fmtPrice(m.fromInput)} hint={m.pricesVerified ? "per 1M tokens" : "per 1M tokens · not verified"} />
          <Stat label="Output from" value={fmtPrice(m.fromOutput)} hint={m.pricesVerified ? "per 1M tokens" : "per 1M tokens · not verified"} />
        </>)}
        <Stat label="Input types" value={<span className="font-sans text-base">{modalities(m.inputs)}</span>} />
        <Stat label="Output types" value={<span className="font-sans text-base">{modalities(m.outputs)}</span>} />
        <Stat label="Knowledge cutoff" value={monthYear(m.trainingCutoff)} />
        <Stat label="Providers" value={deployedCount} hint={deployedCount > 1 ? "automatic failover" : m.released ? `released ${date(m.released)}` : undefined} />
      </dl>
      {!m.pricesVerified && (
        <p className="-mt-8 text-sm text-muted-foreground">
          Prices marked <b className="text-foreground">not verified</b> are placeholders until they are checked against the provider&apos;s official price list. Final prices may differ.
        </p>
      )}

      <Section id="capabilities" title="Capabilities">
        <ul className="flex flex-wrap gap-2">
          {capabilities.map((c) => (<li key={c} className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm"><Check className="size-3.5" aria-hidden />{CAPABILITY_LABEL[c]}</li>))}
        </ul>
      </Section>

      <Section
        id="providers"
        title="Providers"
        description={`Requests go to the first healthy provider; if it fails, the gateway retries the next one automatically. To use one provider only, write its name before the model (for example ${m.routes[0]?.provider ?? "openai"}/${m.id}) or send the header X-Gateway-Provider; then there is no failover to another provider. Prices per 1M tokens${catalog.viewer.signedIn ? " for your organization" : ""}. Performance is measured on our own traffic over the last 24 hours (shown once a route has ${MIN_REQUESTS}+ requests).`}
      >
        <TableFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Provider</TableHead>
                <TableHead>Use only this provider</TableHead>
                <TableHead className="text-right">Input</TableHead>
                <TableHead className="text-right">Output</TableHead>
                <TableHead className="text-right">Cache read</TableHead>
                <TableHead className="text-right">Throughput</TableHead>
                <TableHead className="text-right">First token</TableHead>
                <TableHead className="text-right">Uptime 24h</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {m.routes.map((r) => {
                const s = stats.get(`${m.id}|${r.provider}`);
                return (
                  <TableRow key={r.routeId}>
                    <TableCell>
                      <div className="font-medium">{r.providerName}</div>
                      <div className="text-xs text-muted-foreground">{!r.callable ? "not tried yet" : r.priority === 1 ? "tried first" : `fallback #${r.priority - 1}`} · {r.region}{r.trainsOnData ? " · may train on data" : ""}</div>
                      {!r.callable && <Tone tone="warn" className="mt-1">{servedKind ? "Not deployed yet" : "Not available yet"}</Tone>}
                      {!r.priceVerified && <Tone tone="warn" className="mt-1">Price not verified</Tone>}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <span className="font-mono text-xs">{r.provider}/{m.id}</span>
                        <CopyName text={`${r.provider}/${m.id}`} label={`Copy ${r.provider}/${m.id}, the model name that uses only ${r.providerName}`} />
                      </div>
                    </TableCell>
                    {unitText(r) ? (<>
                      <TableCell className="text-right font-mono">{fmtPrice(r.unitPrice)}<div className="font-sans text-xs text-muted-foreground">{unitText(r)}</div></TableCell>
                      <TableCell className="text-right font-mono">—</TableCell>
                    </>) : (<>
                      <TableCell className="text-right font-mono">{fmtPrice(r.input)}</TableCell>
                      <TableCell className="text-right font-mono">{fmtPrice(r.output)}</TableCell>
                    </>)}
                    <TableCell className="text-right font-mono">{fmtPrice(r.cached)}</TableCell>
                    <TableCell className="text-right font-mono">{s?.tokensPerSec != null ? `${Math.round(s.tokensPerSec)} tok/s` : "—"}</TableCell>
                    <TableCell className="text-right font-mono">{s?.ttftP50Ms != null ? `${Math.round(s.ttftP50Ms)} ms` : "—"}</TableCell>
                    <TableCell className="text-right font-mono">
                      {s?.uptimePct != null ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span aria-hidden className={`size-2 rounded-full ${s.uptimePct >= 99 ? "bg-success" : s.uptimePct >= 95 ? "bg-warning" : "bg-destructive"}`} />
                          {s.uptimePct.toFixed(s.uptimePct >= 99.95 ? 0 : 2)}%
                        </span>
                      ) : "—"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
      </Section>

      {usable && <Section id="code" title="Use it in your code" description="Point any OpenAI or Anthropic SDK at the gateway and use this model ID. Your API key goes in GATEWAY_API_KEY.">
        <CodeExamples model={m.id} baseUrl={baseUrl} embeddings={embeddings} />
      </Section>}

      {catalog.viewer.signedIn && (
        <Section id="usage" title="Your usage" description="Your organization's requests to this model in the last 30 days.">
          {usage && usage.requests > 0 ? (
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border md:grid-cols-4">
              <Stat label="Requests" value={usage.requests.toLocaleString("en-US")} />
              <Stat label="Charged" value={`$${usage.spendUsd.toFixed(2)}`} />
              <Stat label="Input tokens" value={fmtTokens(usage.inputTokens)} />
              <Stat label="Output tokens" value={fmtTokens(usage.outputTokens)} />
            </dl>
          ) : (
            <p className="rounded-xl border p-4 text-sm text-muted-foreground">No requests to this model yet. Try it in the Playground, or use one of the examples above.</p>
          )}
        </Section>
      )}

      {related.length > 0 && (
        <Section id="related" title={`More ${m.vendor} models`}>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {related.map((x) => (
              <li key={x.id}>
                <Link href={href(x.id)} className="flex flex-col gap-1 rounded-xl border p-4 transition-colors hover:bg-secondary/60">
                  <span className="font-medium">{x.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">{fmtTokens(x.context)} context · {fmtPrice(x.fromInput)} in / {fmtPrice(x.fromOutput)} out per 1M</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
