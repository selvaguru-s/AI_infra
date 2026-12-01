"use client";

import { useState, useTransition } from "react";
import { removeOutputSchema, saveOutputSchema } from "@/app/(app)/security-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { TextAreaInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Switch } from "@gateway/ui/components/ui/switch";
import { SCHEMA_EXAMPLE, schemaProblem, type SchemaState } from "@/lib/security-rules";

/** Phase 4 G13b: the output JSON schema of the current project. A matching answer is delivered; a wrong one is asked for again once, then refused. */
export function SecuritySchemaCard({ initial, canEdit }: { initial: SchemaState; canEdit: boolean }) {
  const [saved, setSaved] = useState(initial); // what is stored now
  const [text, setText] = useState(initial?.text ?? "");
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [flash, setFlash] = useState<Flash>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [pending, start] = useTransition();
  const dirty = text.trim() !== (saved?.text ?? "") || enabled !== (saved?.enabled ?? true);
  const save = () => start(async () => {
    const problem = schemaProblem(text);
    if (problem) { setFlash({ kind: "danger", text: problem }); return; }
    const r = await saveOutputSchema(enabled, text);
    if (r.ok) { setSaved({ id: saved?.id ?? "", enabled, text: JSON.stringify(JSON.parse(text), null, 2) }); setText(JSON.stringify(JSON.parse(text), null, 2)); }
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
  });
  return (
    <Card data-testid="schema-card">
      <CardHeader>
        <CardTitle>Required answer format for this project</CardTitle>
        <CardDescription>
          Ask for answers that are always JSON of one shape. A normal (not streamed) chat answer that does not match is sent back to the model once with what was wrong, then
          delivered if it is right now, or refused with a clear error if it is not. Both calls are billed.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FlashAlert flash={flash} />
        <div className="flex items-center gap-3">
          <Switch aria-label="Required answer format: on or off" checked={enabled} disabled={!canEdit || pending} onCheckedChange={setEnabled} />
          <span className="text-sm text-muted-foreground" aria-hidden>{enabled ? "On" : "Off"}</span>
          {!saved && <span className="text-sm text-muted-foreground">No schema saved yet.</span>}
        </div>
        <TextAreaInput label="JSON schema" value={text} onChange={setText} rows={10} disabled={!canEdit || pending} className="font-mono text-xs"
          placeholder={SCHEMA_EXAMPLE} spellCheck={false} />
        <p className="text-xs text-muted-foreground">
          Supported: type, properties, required, items, enum, const, minimum, maximum, minLength, maxLength, minItems, maxItems, additionalProperties and anyOf. Anything else is refused when you
          save, never silently ignored. Applies to /v1/chat/completions without streaming; streamed answers, tool-call answers and the other two APIs are not checked, and a
          request that uses a cheap-model-first agent is checked once without a retry.
        </p>
        {canEdit ? (
          <div className="flex flex-wrap gap-3">
            <Button onClick={save} disabled={!dirty || pending || text.trim() === ""}>{pending ? "Saving…" : "Save"}</Button>
            {!saved && text.trim() === "" && <Button variant="outline" disabled={pending} onClick={() => setText(SCHEMA_EXAMPLE)}>Start from an example</Button>}
            {dirty && !pending && <Button variant="ghost" onClick={() => { setText(saved?.text ?? ""); setEnabled(saved?.enabled ?? true); setFlash(null); }}>Discard changes</Button>}
            {saved && <Button variant="ghost" disabled={pending} onClick={() => { setErr(null); setConfirm(true); }}>Remove the schema</Button>}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Only owners and admins can change this.</p>
        )}
      </CardContent>
      <Dialog isOpen={confirm} onClose={() => setConfirm(false)} title="Remove the required format?"
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => saved && start(async () => {
            const r = await removeOutputSchema();
            if (r.ok) { setConfirm(false); setSaved(null); setText(""); setEnabled(true); setFlash({ kind: "success", text: "The schema was removed." }); } else setErr(r.error);
          })}>Remove</Button></>}>
        <div className="flex flex-col gap-3">{err && <FlashAlert flash={{ kind: "danger", text: err }} />}<p className="text-sm">Answers are no longer checked against it (gateways pick that up within a minute).</p></div>
      </Dialog>
    </Card>
  );
}
