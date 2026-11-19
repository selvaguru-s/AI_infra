// Diagram building blocks for the docs. They are made of normal page text (HTML + theme tokens), not pictures: they reflow (sideways on wide screens,
// stacked on phones), keep full-size readable text, work in light and dark, can be selected and copied, and screen readers read them in order.
// Every diagram is a <figure data-diagram="id"> with a visible title and caption, and no meaning is carried by colour alone.
import type { ReactNode } from "react";

export function Figure({ id, title, caption, children }: { id: string; title: string; caption?: string; children: ReactNode }) {
  return (
    <figure data-diagram={id} aria-labelledby={`${id}-title`} className="not-prose my-6 rounded-xl border bg-card p-4 sm:p-5">
      <p id={`${id}-title`} className="mb-4 text-sm font-semibold">{title}</p>
      {children}
      {caption && <figcaption className="mt-4 text-sm leading-relaxed text-muted-foreground">{caption}</figcaption>}
    </figure>
  );
}

const CHIP = {
  neutral: "bg-secondary text-foreground",
  good: "border border-[color:var(--success-text)] text-[color:var(--success-text)]",
  warn: "border border-[color:var(--warning-text)] text-[color:var(--warning-text)]",
  bad: "border border-[color:var(--destructive-text)] text-[color:var(--destructive-text)]",
} as const;
export type Tone = keyof typeof CHIP;
export const Chip = ({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) => (
  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${CHIP[tone]}`}>{children}</span>
);

export type FlowStep = { title: string; text?: ReactNode; tag?: { text: string; tone?: Tone }; exits?: { text: string; tone?: Tone }[] };

/** Numbered steps: sideways with arrows on wide screens, stacked with down arrows on phones. `exits` are the ways out of a step (errors, branches). */
export function Flow({ id, title, caption, steps, loopBack }: { id: string; title: string; caption?: string; steps: FlowStep[]; loopBack?: string }) {
  return (
    <Figure id={id} title={title} caption={caption}>
      <ol className="flex flex-col gap-6 md:flex-row md:flex-wrap md:gap-x-8 md:gap-y-6">
        {steps.map((s, i) => (
          <li key={s.title} data-step className="relative flex min-w-0 flex-col md:min-w-[9.5rem] md:flex-1">
            <div className="flex h-full flex-col gap-1.5 rounded-lg border bg-background p-3">
              <p className="flex items-start gap-2 text-sm font-semibold leading-snug"><span aria-hidden className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">{i + 1}</span><span>{s.title}</span></p>
              {s.text && <p className="text-sm leading-snug text-muted-foreground">{s.text}</p>}
              {s.tag && <p><Chip tone={s.tag.tone}>{s.tag.text}</Chip></p>}
              {s.exits && s.exits.length > 0 && (
                <ul className="mt-auto flex flex-wrap gap-1.5 pt-1" aria-label="Ways out of this step">
                  {s.exits.map((e) => <li key={e.text}><Chip tone={e.tone ?? "bad"}>{e.text}</Chip></li>)}
                </ul>
              )}
            </div>
            {i < steps.length - 1 && (
              <span aria-hidden className="absolute -bottom-5 left-1/2 -translate-x-1/2 text-lg leading-none text-muted-foreground md:top-1/2 md:right-[-1.35rem] md:bottom-auto md:left-auto md:-translate-y-1/2 md:translate-x-0">
                <span className="md:hidden">↓</span><span className="hidden md:inline">→</span>
              </span>
            )}
          </li>
        ))}
      </ol>
      {loopBack && <p data-loop className="mt-4 flex items-center gap-2 text-sm text-muted-foreground"><span aria-hidden>↺</span>{loopBack}</p>}
    </Figure>
  );
}

/** A precedence stack: the first level wins. */
export function Ladder({ id, title, caption, levels, topLabel = "wins", bottomLabel }: { id: string; title: string; caption?: string; levels: { title: string; text?: ReactNode }[]; topLabel?: string; bottomLabel?: string }) {
  return (
    <Figure id={id} title={title} caption={caption}>
      <div className="flex gap-3">
        <div aria-hidden className="flex w-6 shrink-0 flex-col items-center justify-between py-1 text-xs text-muted-foreground">
          <span className="[writing-mode:vertical-rl]">{topLabel}</span><span>↓</span>{bottomLabel && <span className="[writing-mode:vertical-rl]">{bottomLabel}</span>}
        </div>
        <ol className="flex-1 space-y-2">
          {levels.map((l, i) => (
            <li key={l.title} data-step className="rounded-lg border bg-background p-3" style={{ marginLeft: `${i * 0.5}rem` }}>
              <p className="text-sm font-semibold"><span className="mr-2 text-muted-foreground">{i + 1}.</span>{l.title}</p>
              {l.text && <p className="mt-0.5 text-sm leading-snug text-muted-foreground">{l.text}</p>}
            </li>
          ))}
        </ol>
      </div>
    </Figure>
  );
}

export type Col = { title: string; badge?: { text: string; tone?: Tone }; lines?: ReactNode[]; code?: string };

/** Side-by-side cards (stacked on phones). A column can hold bullet lines or a code sample. */
export function Columns({ id, title, caption, cols }: { id: string; title: string; caption?: string; cols: Col[] }) {
  const grid = cols.length >= 4 ? "md:grid-cols-2 lg:grid-cols-4" : cols.length === 3 ? "md:grid-cols-3" : "md:grid-cols-2";
  return (
    <Figure id={id} title={title} caption={caption}>
      <ul className={`grid gap-3 ${grid}`}>
        {cols.map((c) => (
          <li key={c.title} data-step className="flex min-w-0 flex-col gap-2 rounded-lg border bg-background p-3">
            <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">{c.title}{c.badge && <Chip tone={c.badge.tone}>{c.badge.text}</Chip>}</p>
            {c.lines && <ul className="space-y-1 text-sm leading-snug text-muted-foreground">{c.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>}
            {c.code && <pre tabIndex={0} aria-label={`${c.title} code`} className="overflow-x-auto rounded-md border bg-muted p-2 text-xs leading-relaxed"><code>{c.code}</code></pre>}
          </li>
        ))}
      </ul>
    </Figure>
  );
}

/** A horizontal meter from 0 to `max` with labelled marks and zones. The marks are also listed as text. */
export function Meter({ id, title, caption, unit = "", max, zones, marks }: { id: string; title: string; caption?: string; unit?: string; max: number; zones: { from: number; to: number; label: string; tone: Tone }[]; marks: { at: number; label: string }[] }) {
  const fill = { neutral: "bg-muted", good: "bg-[color:var(--success)]/35", warn: "bg-[color:var(--warning)]/45", bad: "bg-[color:var(--destructive)]/40" } as const;
  return (
    <Figure id={id} title={title} caption={caption}>
      <div className="relative h-8 overflow-hidden rounded-md border">
        {zones.map((z) => <div key={z.label} aria-hidden className={`absolute inset-y-0 ${fill[z.tone]}`} style={{ left: `${(z.from / max) * 100}%`, width: `${((z.to - z.from) / max) * 100}%` }} />)}
        {marks.map((m) => <div key={m.label} aria-hidden className="absolute inset-y-0 w-0.5 bg-foreground" style={{ left: `${Math.min((m.at / max) * 100, 99.6)}%` }} />)}
      </div>
      <div className="relative mt-1 h-4 text-xs text-muted-foreground" aria-hidden>
        <span className="absolute left-0">0{unit}</span><span className="absolute right-0">{max}{unit}</span>
      </div>
      <ul className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
        {zones.map((z) => <li key={z.label} data-zone className="flex items-start gap-2"><Chip tone={z.tone}>{z.from}{unit}–{z.to}{unit}</Chip><span>{z.label}</span></li>)}
        {marks.map((m) => <li key={m.label} data-mark className="flex items-start gap-2"><Chip>{m.at}{unit}</Chip><span>{m.label}</span></li>)}
      </ul>
    </Figure>
  );
}

export type SplitRow = { label: string; parts: { name: string; pct: number; note?: string }[] };

/** One or more bars divided into labelled shares. The shares are always spelled out below the bar too (small shares are not readable inside it). */
export function SplitBar({ id, title, caption, rows }: { id: string; title: string; caption?: string; rows: SplitRow[] }) {
  const shade = ["bg-foreground/80", "bg-foreground/35", "bg-foreground/15", "bg-foreground/55"];
  return (
    <Figure id={id} title={title} caption={caption}>
      <div className="space-y-5">
        {rows.map((r) => (
          <div key={r.label} data-row>
            <p className="mb-1.5 text-sm font-medium">{r.label}</p>
            <div className="flex h-6 overflow-hidden rounded-md border" aria-hidden>
              {r.parts.map((p, i) => <div key={p.name} className={shade[i % shade.length]} style={{ width: `${p.pct}%` }} />)}
            </div>
            <ul className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
              {r.parts.map((p, i) => (
                <li key={p.name} data-part className="flex items-start gap-2">
                  <span aria-hidden className={`mt-1.5 size-3 shrink-0 rounded-sm border ${shade[i % shade.length]}`} />
                  <span><strong>{p.pct}%</strong> {p.name}{p.note && <span className="text-muted-foreground"> · {p.note}</span>}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Figure>
  );
}

export type MapGroup = { title: string; note?: string; items: { name: string; text: string }[] };

/** A system map: groups of components as cards, plus the connections between them as a numbered list. */
export function SystemMap({ id, title, caption, groups, links }: { id: string; title: string; caption?: string; groups: MapGroup[]; links: string[] }) {
  return (
    <Figure id={id} title={title} caption={caption}>
      <ul className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
        {groups.map((g) => (
          <li key={g.title} data-step className="rounded-lg border bg-background p-3">
            <p className="text-sm font-semibold">{g.title}</p>
            {g.note && <p className="text-xs text-muted-foreground">{g.note}</p>}
            <ul className="mt-2 space-y-1.5 text-sm leading-snug">
              {g.items.map((it) => <li key={it.name}><code className="text-xs">{it.name}</code> <span className="text-muted-foreground">{it.text}</span></li>)}
            </ul>
          </li>
        ))}
      </ul>
      <p className="mt-4 mb-1 text-sm font-semibold">How they talk to each other</p>
      <ol className="list-decimal space-y-1 pl-5 text-sm leading-snug text-muted-foreground">{links.map((l) => <li key={l}>{l}</li>)}</ol>
    </Figure>
  );
}

export type SeqMessage = { from: number; to: number; text: string; dashed?: boolean; note?: string };

/** A sequence diagram (who calls whom, top to bottom) as SVG at its natural size, inside a keyboard-focusable, horizontally scrollable region, followed by the same steps in words. */
export function Sequence({ id, title, caption, actors, messages, colW = 150 }: { id: string; title: string; caption?: string; actors: string[]; messages: SeqMessage[]; colW?: number }) {
  const rowH = 44, top = 46, w = actors.length * colW, h = top + messages.length * rowH + 16;
  const x = (i: number) => i * colW + colW / 2;
  return (
    <Figure id={id} title={title} caption={caption}>
      <div role="region" tabIndex={0} aria-label={`${title}: diagram (scrolls sideways on small screens)`} className="overflow-x-auto rounded-md border bg-background">
        <svg role="img" aria-label={`${title}. The steps are listed in words below.`} viewBox={`0 0 ${w} ${h}`} className="mx-auto block text-foreground" style={{ width: "100%", height: "auto", maxWidth: w, minWidth: Math.round(w * 0.8) }}>
          <defs><marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor" /></marker></defs>
          {actors.map((a, i) => (
            <g key={a}>
              <rect x={x(i) - 62} y={6} width={124} height={28} rx={6} fill="var(--card)" stroke="var(--border)" strokeWidth={1.5} />
              <text x={x(i)} y={25} textAnchor="middle" fontSize={13} fontWeight={600} fill="currentColor">{a}</text>
              <line x1={x(i)} y1={34} x2={x(i)} y2={h - 6} stroke="var(--border)" strokeWidth={1.5} strokeDasharray="4 4" />
            </g>
          ))}
          {messages.map((m, i) => {
            const y = top + i * rowH + 18, x1 = x(m.from), x2 = x(m.to), self = m.from === m.to;
            return (
              <g key={i}>
                {self ? <path d={`M ${x1} ${y - 8} h 36 v 16 h -34`} fill="none" stroke="currentColor" strokeWidth={1.5} markerEnd={`url(#${id}-arrow)`} />
                  : <line x1={x1} y1={y} x2={x2 + (x2 > x1 ? -2 : 2)} y2={y} stroke="currentColor" strokeWidth={1.5} strokeDasharray={m.dashed ? "5 4" : undefined} markerEnd={`url(#${id}-arrow)`} />}
                <text x={self ? x1 + 44 : (x1 + x2) / 2} y={y - 6} textAnchor={self ? "start" : "middle"} fontSize={12.5} fill="currentColor">{`${i + 1}. ${m.text}`}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="mt-4 mb-1 text-sm font-semibold">In words</p>
      <ol data-words className="list-decimal space-y-1 pl-5 text-sm leading-snug text-muted-foreground">
        {messages.map((m, i) => <li key={i}><strong className="text-foreground">{actors[m.from]}</strong>{m.from === m.to ? " " : <> → <strong className="text-foreground">{actors[m.to]}</strong>: </>}{m.text}{m.note && <> — {m.note}</>}</li>)}
      </ol>
    </Figure>
  );
}
