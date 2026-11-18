import { AlertTriangle, FlaskConical, Info, Lightbulb } from "lucide-react";

const KINDS = {
  note: { icon: Info, label: "Note" },
  tip: { icon: Lightbulb, label: "Tip" },
  beta: { icon: FlaskConical, label: "Beta / estimate" },
  warning: { icon: AlertTriangle, label: "Be careful" },
} as const;

/** A highlighted note. `beta` marks something that is an estimate, a placeholder or not finished, so the docs never oversell. */
export function Callout({ kind = "note", title, children }: { kind?: keyof typeof KINDS; title?: string; children: React.ReactNode }) {
  const k = KINDS[kind];
  const Icon = k.icon;
  return (
    <aside role="note" data-callout={kind} className="not-prose flex gap-3 rounded-lg border bg-secondary p-4 text-sm leading-relaxed">
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 [&>*+*]:mt-2">
        <p className="font-semibold">{title ?? k.label}</p>
        <div>{children}</div>
      </div>
    </aside>
  );
}
