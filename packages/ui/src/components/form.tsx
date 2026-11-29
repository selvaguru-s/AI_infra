"use client";

import { useId } from "react";
import { Badge } from "./ui/badge";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";
import { cn } from "../lib/utils";

/**
 * Small, consistent building blocks on top of shadcn/ui so every form and table in the app looks and behaves the same.
 * Labels are always real <label for>, so screen readers (and tests) find fields by their visible label.
 */

export function TextInput({ label, value, onChange, hint, className, required, ...rest }: {
  label: string; value: string; onChange: (v: string) => void; hint?: React.ReactNode; className?: string; required?: boolean;
} & Omit<React.ComponentProps<"input">, "value" | "onChange" | "className">) {
  const id = useId();
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} required={required} {...rest} />
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function TextAreaInput({ label, value, onChange, className, ...rest }: {
  label: string; value: string; onChange: (v: string) => void; className?: string;
} & Omit<React.ComponentProps<"textarea">, "value" | "onChange" | "className">) {
  const id = useId();
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} {...rest} />
    </div>
  );
}

/** A select whose accessible name is `label`; `showLabel` also prints it above the control. */
export function SimpleSelect({ label, value, onChange, items, className, showLabel = false, disabled }: {
  label: string; value: string; onChange: (v: string) => void; items: readonly (readonly [string, React.ReactNode])[]; className?: string; showLabel?: boolean; disabled?: boolean;
}) {
  const id = useId();
  // Radix Select cannot hold "" as a value: map it to a sentinel and back
  const EMPTY = "__any__";
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {showLabel && <Label htmlFor={id}>{label}</Label>}
      <Select value={value === "" ? EMPTY : value} onValueChange={(v) => onChange(v === EMPTY ? "" : v)} disabled={disabled}>
        <SelectTrigger id={id} aria-label={showLabel ? undefined : label} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {items.map(([v, l]) => (<SelectItem key={v || EMPTY} value={v === "" ? EMPTY : v}>{l}</SelectItem>))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function SwitchField({ label, checked, onChange, description }: { label: string; checked: boolean; onChange: (v: boolean) => void; description?: React.ReactNode }) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} className="mt-0.5" />
      <div className="flex flex-col gap-1">
        <Label htmlFor={id}>{label}</Label>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
    </div>
  );
}

/** Bordered, horizontally scrollable frame for a table (wide tables scroll inside it, never the page). */
export function TableFrame({ children, className }: { children: React.ReactNode; className?: string }) {
  // tabIndex: a region that can scroll sideways must be reachable by keyboard (WCAG 2.1.1)
  return <div tabIndex={0} className={cn("overflow-x-auto rounded-xl border focus-visible:outline-2", className)}>{children}</div>;
}

const TONE = {
  neutral: "",
  good: "border-transparent bg-success/15 text-[color:var(--success-text)]",
  warn: "border-transparent bg-warning/20 text-[color:var(--warning-text)]",
  bad: "border-transparent bg-destructive/15 text-[color:var(--destructive-text)]",
} as const;

/** A status label. Status colours (green / amber / red) are only for state. The customer app also has an emerald BRAND accent (packages/ui/src/emerald.css), which is not a status; the operator app stays black and white. */
export function Tone({ tone = "neutral", children, className }: { tone?: keyof typeof TONE; children: React.ReactNode; className?: string }) {
  return <Badge variant={tone === "neutral" ? "secondary" : "outline"} className={cn(TONE[tone], className)}>{children}</Badge>;
}
