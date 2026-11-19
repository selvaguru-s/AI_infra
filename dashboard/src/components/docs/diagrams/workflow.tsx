// A small flowchart engine for the docs: nodes on a grid (start/end pills, process boxes, decision diamonds, stores, actors) joined by routed arrows with labels.
// Everything is SVG drawn at its natural size with theme colours (light and dark), inside a keyboard-focusable region that scrolls sideways on a phone, so text never shrinks.
// Every workflow has a title, a description for screen readers, and the same steps written out in words underneath.
import type { ReactNode } from "react";
import { Figure } from "./primitives";

export type Kind = "start" | "end" | "process" | "decision" | "store" | "actor" | "good" | "bad";
export type WNode = { id: string; label: string; sub?: string; col: number; row: number; kind?: Kind };
export type Tone = "good" | "bad" | "neutral";
/** `sides` = two letters (t, b, l, r): where the arrow leaves the first node and enters the second. `via` = grid points the arrow passes through. */
export type WEdge = { from: string; to: string; label?: string; tone?: Tone; dashed?: boolean; sides?: string; via?: [number, number][] };

const TITLE_PX = 13.5, SUB_PX = 12, LINE = 17, PAD = 28;

type Geo = { x: number; y: number; w: number; h: number; lines: { t: string; sub: boolean }[]; n: WNode };

const TW = 7.1, SW = 6.3; // average glyph widths (px) of the 13.5 px bold title and the 12 px sub text

function wrap(t: string, maxPx: number, per: number): string[] {
  if (t.length * per <= maxPx) return [t];
  const out: string[] = [];
  let cur = "";
  for (const word of t.split(" ")) {
    const next = cur ? `${cur} ${word}` : word;
    if (cur && next.length * per > maxPx) { out.push(cur); cur = word; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

function geometry(nodes: WNode[], cw: number, rh: number): Map<string, Geo> {
  const m = new Map<string, Geo>();
  for (const n of nodes) {
    const kind = n.kind ?? "process";
    const maxText = kind === "decision" ? cw : cw - 48; // decisions are written short on purpose
    const raw = [...n.label.split("\n").map((t) => ({ t, sub: false })), ...(n.sub ? n.sub.split("\n").map((t) => ({ t, sub: true })) : [])];
    const lines = raw.flatMap((l) => (kind === "decision" ? [l] : wrap(l.t, maxText, l.sub ? SW : TW).map((t) => ({ t, sub: l.sub }))));
    const textW = Math.max(...lines.map((l) => l.t.length * (l.sub ? SW : TW)));
    let w = Math.min(cw - 14, Math.max(textW + 26, 92)), h = lines.length * LINE + 20;
    if (kind === "decision") { w = Math.min(cw - 8, Math.max(textW * 1.95 + 24, 112)); h = Math.max(lines.length * LINE + 44, 76); }
    if (kind === "start" || kind === "end") h = Math.max(lines.length * LINE + 14, 38);
    if (kind === "store") h = lines.length * LINE + 34;
    m.set(n.id, { x: PAD + n.col * cw + cw / 2, y: PAD + n.row * rh + rh / 2, w, h, lines, n });
  }
  return m;
}

const anchor = (g: Geo, side: string) => (side === "t" ? { x: g.x, y: g.y - g.h / 2 } : side === "b" ? { x: g.x, y: g.y + g.h / 2 } : side === "l" ? { x: g.x - g.w / 2, y: g.y } : { x: g.x + g.w / 2, y: g.y });
const horiz = (s: string) => s === "l" || s === "r";

function inferSides(a: Geo, b: Geo): string {
  const dx = b.x - a.x, dy = b.y - a.y;
  if (Math.abs(dy) < 1) return dx > 0 ? "rl" : "lr";
  if (Math.abs(dx) < 1) return dy > 0 ? "bt" : "tb";
  return `${dx > 0 ? "r" : "l"}${dy > 0 ? "t" : "b"}`;
}

type Pt = { x: number; y: number };
function route(a: Geo, b: Geo, e: WEdge, cw: number, rh: number): Pt[] {
  const sides = e.sides ?? inferSides(a, b);
  const s = anchor(a, sides[0]), t = anchor(b, sides[1]);
  const mid = (e.via ?? []).map(([c, r]) => ({ x: PAD + c * cw + cw / 2, y: PAD + r * rh + rh / 2 }));
  const pts: Pt[] = [s];
  const seq = [...mid, t];
  let prev = s, prevHoriz = horiz(sides[0]);
  seq.forEach((q, i) => {
    const last = i === seq.length - 1;
    if (Math.abs(q.x - prev.x) > 0.5 && Math.abs(q.y - prev.y) > 0.5) {
      if (last) {
        const endH = horiz(sides[1]);
        if (prevHoriz && endH) { const mx = (prev.x + q.x) / 2; pts.push({ x: mx, y: prev.y }, { x: mx, y: q.y }); }
        else if (!prevHoriz && !endH) { const my = (prev.y + q.y) / 2; pts.push({ x: prev.x, y: my }, { x: q.x, y: my }); }
        else if (prevHoriz) pts.push({ x: q.x, y: prev.y });
        else pts.push({ x: prev.x, y: q.y });
      } else pts.push(prevHoriz ? { x: q.x, y: prev.y } : { x: prev.x, y: q.y });
    }
    pts.push(q);
    prevHoriz = Math.abs(q.y - prev.y) < 0.5;
    prev = q;
  });
  return pts;
}

function labelSpot(pts: Pt[]): Pt {
  let best = 0, at = pts[0];
  for (let i = 0; i < pts.length - 1; i++) {
    const len = Math.abs(pts[i + 1].x - pts[i].x) + Math.abs(pts[i + 1].y - pts[i].y);
    if (len > best) { best = len; at = { x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2 }; }
  }
  return at;
}

const TONE = { good: "var(--success-text)", bad: "var(--destructive-text)", neutral: "currentColor" } as const;

function Shape({ g }: { g: Geo }) {
  const k = g.n.kind ?? "process";
  const { x, y, w, h } = g;
  const stroke = k === "good" ? "var(--success-text)" : k === "bad" ? "var(--destructive-text)" : "currentColor";
  const common = { stroke, strokeWidth: k === "actor" ? 2.2 : 1.6, strokeOpacity: k === "good" || k === "bad" || k === "actor" ? 1 : 0.55 } as const;
  if (k === "decision") return <polygon points={`${x},${y - h / 2} ${x + w / 2},${y} ${x},${y + h / 2} ${x - w / 2},${y}`} fill="var(--secondary)" {...common} />;
  if (k === "start") return <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={h / 2} fill="var(--primary)" stroke="var(--primary)" />;
  if (k === "end") return <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={h / 2} fill="var(--secondary)" {...common} />;
  if (k === "store") {
    const ry = 8, top = y - h / 2;
    return (
      <g {...common} fill="var(--card)">
        <path d={`M ${x - w / 2} ${top + ry} v ${h - 2 * ry} a ${w / 2} ${ry} 0 0 0 ${w} 0 v ${-(h - 2 * ry)}`} fill="var(--card)" />
        <ellipse cx={x} cy={top + ry} rx={w / 2} ry={ry} fill="var(--secondary)" />
      </g>
    );
  }
  return <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={k === "actor" ? 4 : 9} fill={k === "good" ? "var(--card)" : "var(--background)"} {...common} />;
}

export function Workflow({ id, title, desc, nodes, edges, words, cw = 150, rh = 104, caption }: {
  id: string; title: string; desc?: string; nodes: WNode[]; edges: WEdge[]; words: ReactNode[]; cw?: number; rh?: number; caption?: string;
}) {
  const geo = geometry(nodes, cw, rh);
  const routes = edges.map((e) => {
    const a = geo.get(e.from), b = geo.get(e.to);
    if (!a || !b) throw new Error(`workflow ${id}: unknown node in edge ${e.from} -> ${e.to}`);
    return { e, pts: route(a, b, e, cw, rh) };
  });
  const xs = [...Array.from(geo.values()).flatMap((g) => [g.x - g.w / 2, g.x + g.w / 2]), ...routes.flatMap((r) => r.pts.map((p) => p.x))];
  const ys = [...Array.from(geo.values()).flatMap((g) => [g.y - g.h / 2, g.y + g.h / 2]), ...routes.flatMap((r) => r.pts.map((p) => p.y))];
  const minX = Math.min(...xs) - 18, maxX = Math.max(...xs) + 18, minY = Math.min(...ys) - 14, maxY = Math.max(...ys) + 14;
  const W = Math.round(maxX - minX), H = Math.round(maxY - minY);
  const mk = (tone: Tone) => `${id}-arrow-${tone}`;
  return (
    <Figure id={id} title={title} caption={caption}>
      <div role="region" tabIndex={0} aria-label={`${title}: diagram (scrolls sideways on small screens)`} className="overflow-x-auto rounded-lg border bg-background">
        <svg role="img" aria-label={`${title}. ${desc ?? "The steps are written out below the diagram."}`} viewBox={`${minX} ${minY} ${W} ${H}`} className="mx-auto block text-foreground" style={{ width: "100%", height: "auto", maxWidth: W, minWidth: Math.round(W * 0.8) }}>
          <defs>
            {(["good", "bad", "neutral"] as Tone[]).map((t) => (
              <marker key={t} id={mk(t)} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L10 5L0 10z" fill={TONE[t]} /></marker>
            ))}
          </defs>
          {routes.map(({ e, pts }, i) => {
            const tone = e.tone ?? "neutral";
            const d = pts.map((p, j) => `${j ? "L" : "M"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
            const spot = e.label ? labelSpot(pts) : null;
            const lw = e.label ? e.label.length * 6.4 + 12 : 0;
            return (
              <g key={i} data-edge>
                <path d={d} fill="none" stroke={TONE[tone]} strokeWidth={1.7} strokeLinejoin="round" strokeDasharray={e.dashed ? "6 4" : undefined} markerEnd={`url(#${mk(tone)})`} />
                {spot && (
                  <g>
                    <rect x={spot.x - lw / 2} y={spot.y - 10} width={lw} height={20} rx={5} fill="var(--background)" stroke="none" />
                    <text x={spot.x} y={spot.y + 4.5} textAnchor="middle" fontSize={12} fontWeight={600} fill={TONE[tone]}>{e.label}</text>
                  </g>
                )}
              </g>
            );
          })}
          {Array.from(geo.values()).map((g) => {
            const dark = g.n.kind === "start";
            return (
              <g key={g.n.id} data-step>
                <Shape g={g} />
                {g.lines.map((l, i) => (
                  <text key={i} x={g.x} y={g.y - ((g.lines.length - 1) * LINE) / 2 + i * LINE + (g.n.kind === "store" ? 7 : 4.5)} textAnchor="middle" fontSize={l.sub ? SUB_PX : TITLE_PX} fontWeight={l.sub ? 400 : 600}
                    fill={dark ? "var(--primary-foreground)" : l.sub ? "var(--muted-foreground)" : "currentColor"}>{l.t}</text>
                ))}
              </g>
            );
          })}
        </svg>
      </div>
      <p className="mt-4 mb-1 text-sm font-semibold">In words</p>
      <ol data-words className="list-decimal space-y-1 pl-5 text-sm leading-snug text-muted-foreground">{words.map((w, i) => <li key={i}>{w}</li>)}</ol>
    </Figure>
  );
}
