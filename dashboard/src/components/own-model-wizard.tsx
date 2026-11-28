"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useTransition } from "react";
import { Sparkles } from "lucide-react";
import { SimpleSelect, TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { FlashAlert } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { createTrainingUpload, submitOwnModelRequest } from "@/app/(app)/own-models-actions";
import { queueTrainingBuild } from "@/app/(app)/training-data-actions";
import { EmptyState } from "@/components/empty-state";
import { bestDataset, GOALS, ownModelFormProblem, rankModels, suggestName, trainingEstimate, type BaseModelOption, type Goal, type OwnModelForm } from "@/lib/own-models";
import type { TrainingDataset } from "@/lib/own-models-store";
import { DEFAULT_BUILD_FORM, isActive } from "@/lib/training-build";
import { parseTrainingJsonl } from "@/lib/training-upload";
import { estimateSavings, savingsDetail, savingsHeadline, type Traffic } from "@/lib/savings-own-model";

type BuildState = { id: string; name: string; status: string; error: string | null };

export function OwnModelWizard({ projectName, datasets, baseModels, sourceModels, traffic, initialDatasetId, collecting, builds }: { projectName: string; datasets: TrainingDataset[]; baseModels: BaseModelOption[]; sourceModels: string[]; traffic: Record<string, Traffic>; initialDatasetId: string; collecting: boolean; builds: BuildState[] }) {
  const router = useRouter();
  const first = datasets.find((d) => d.id === initialDatasetId) ?? bestDataset(datasets);
  const mostUsed = (d?: TrainingDataset) => {
    const best = Object.entries(d?.models ?? {}).filter(([k]) => sourceModels.includes(k)).sort((a, b) => b[1] - a[1])[0]?.[0];
    return best ?? sourceModels[0] ?? "";
  };
  const [f, setF] = useState<OwnModelForm>({ datasetId: first?.id ?? "", baseId: "", sourceModel: mostUsed(first), goal: "cheaper", name: first ? suggestName(first.name) : "", note: "" });
  const [baseManual, setBaseManual] = useState(false);
  const [nameManual, setNameManual] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const dataset = datasets.find((d) => d.id === f.datasetId);
  const ranked = useMemo(() => (dataset ? rankModels(baseModels, dataset.stats, f.goal) : []), [dataset, baseModels, f.goal]);
  const recommended = ranked.find((r) => r.recommended)?.model.id ?? "";
  const baseId = baseManual && ranked.some((r) => r.model.id === f.baseId && r.fits) ? f.baseId : recommended; // follow the recommendation until the person picks one
  const chosen = ranked.find((r) => r.model.id === baseId);
  const form: OwnModelForm = { ...f, baseId };
  const savings = chosen && dataset ? estimateSavings(traffic[f.sourceModel], { input: chosen.model.input_price_per_1m, output: chosen.model.output_price_per_1m }, trainingEstimate(chosen.model, dataset.stats.trainExamples)) : null;

  const set = (patch: Partial<OwnModelForm>) => setF({ ...f, ...patch });
  const pickDataset = (d: TrainingDataset) => setF({ ...f, datasetId: d.id, sourceModel: mostUsed(d), name: nameManual ? f.name : suggestName(d.name) });
  const submit = () => {
    const problem = ownModelFormProblem(form);
    if (problem) { setErr(problem); return; }
    setErr(null);
    start(async () => {
      const r = await submitOwnModelRequest(form);
      if (r.ok && r.id) router.push(`/own-models/${r.id}`); else if (!r.ok) setErr(r.error);
    });
  };

  // Adding a dataset without leaving the page: build one from the last 30 days of traffic, or take the person's own file
  const [buildName, setBuildName] = useState("training-data");
  const [buildMsg, setBuildMsg] = useState<string | null>(null);
  const [upName, setUpName] = useState("");
  const [upFile, setUpFile] = useState<{ name: string; text: string } | null>(null);
  const [upErrors, setUpErrors] = useState<{ line: number; message: string }[]>([]);
  const [upErr, setUpErr] = useState<string | null>(null);
  const activeBuild = builds.find((b) => isActive(b.status));
  const failedBuild = !activeBuild && builds[0]?.status === "failed" ? builds[0] : null;
  useEffect(() => { // while a build runs, look for the result every few seconds
    if (!activeBuild) return;
    const t = setInterval(() => router.refresh(), 3000);
    return () => clearInterval(t);
  }, [activeBuild, router]);
  const startBuild = () => {
    setBuildMsg(null);
    start(async () => {
      const r = await queueTrainingBuild({ ...DEFAULT_BUILD_FORM, name: buildName }, { range: "30d" });
      if (r.ok) { setBuildMsg(r.message ?? "Build started."); router.refresh(); } else setBuildMsg(r.error);
    });
  };
  const pickFile = async (file: File | undefined) => {
    setUpErrors([]); setUpErr(null); setUpFile(null);
    if (!file) return;
    const text = await file.text();
    const parsed = parseTrainingJsonl(text);
    if (parsed.errors.length > 0) { setUpErrors(parsed.errors); setUpErr(`${parsed.errors.length >= 50 ? "50 or more" : parsed.errors.length} problem${parsed.errors.length === 1 ? "" : "s"} in the file. Fix them and choose it again.`); return; }
    setUpFile({ name: file.name, text });
    if (!upName) setUpName(file.name.replace(/\.(jsonl|json|txt)$/i, "").slice(0, 100));
  };
  const sendUpload = () => {
    if (!upFile) { setUpErr("Choose a file first."); return; }
    setUpErr(null); setUpErrors([]);
    start(async () => {
      const r = await createTrainingUpload(upName, upFile.name, upFile.text);
      if (r.ok && r.datasetId) router.push(`/own-models/new?dataset=${r.datasetId}`);
      else if (!r.ok) { setUpErr(r.error); setUpErrors(r.lineErrors ?? []); }
    });
  };
  if (baseModels.length === 0) {
    return <div className="mx-auto max-w-4xl"><EmptyState icon={Sparkles} title="No base models are on offer yet." hint="We have not switched any open-source model on for customers yet. Please check back soon." action={<Button asChild variant="outline"><Link href="/own-models">Back</Link></Button>} /></div>;
  }

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <PageHeader title="Ask for an own model" description={`Project: ${projectName} · we train an open-source model on your data and serve it like any other model. You see a price first; nothing starts until you accept.`} />
      {err && <FlashAlert flash={{ kind: "danger", text: err }} />}

      <Card>
        <CardHeader><CardTitle>1. Training dataset</CardTitle><CardDescription>The examples the model learns from. It is locked when you send the request, so it cannot change while we train.</CardDescription></CardHeader>
        <CardContent>
          <fieldset className="flex flex-col gap-2">
            <legend className="sr-only">Training dataset</legend>
            {datasets.map((d) => (
              <label key={d.id} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm has-[:checked]:border-foreground">
                <input type="radio" name="dataset" className="mt-1" checked={f.datasetId === d.id} onChange={() => pickDataset(d)} />
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium">{d.name} v{d.version}</span>
                  <span className="text-muted-foreground">{d.stats.trainExamples.toLocaleString("en-US")} for training, {d.stats.heldOut.toLocaleString("en-US")} held back for testing{d.stats.useCases.length ? ` · ${d.stats.useCases.join(", ")}` : ""}</span>
                  {d.warnings.map((w) => <span key={w} className="text-muted-foreground">Note: {w}</span>)}
                </span>
              </label>
            ))}
          </fieldset>
          {datasets.length === 0 && <p className="text-sm text-muted-foreground">You have no training dataset yet. Build one from your traffic or add your own file below.</p>}
        </CardContent>
      </Card>

      <Card data-testid="add-dataset">
        <CardHeader><CardTitle>{datasets.length === 0 ? "Add a training dataset" : "Need a different dataset?"}</CardTitle><CardDescription>Build one from your collected traffic, or add your own file. No download needed. Looking for more examples? See <Link className="underline" href="/own-models/public-datasets">public datasets</Link> you could add to your file.</CardDescription></CardHeader>
        <CardContent className="grid gap-6 md:grid-cols-2">
          <div className="flex flex-col gap-3" data-testid="build-here">
            <h3 className="text-sm font-medium">Build from my traffic</h3>
            {collecting ? (
              <>
                <p className="text-sm text-muted-foreground">Uses the last 30 days of your collected samples. It removes duplicates and low-quality answers and keeps about 10% back for testing. Fine-tune the filters on the <Link className="underline" href="/training">Training data page</Link>.</p>
                {activeBuild ? <p role="status" className="text-sm">Building “{activeBuild.name}”… this page updates by itself.</p> : (
                  <>
                    <TextInput label="Dataset name" value={buildName} onChange={setBuildName} className="max-w-xs" />
                    <Button className="self-start" disabled={pending} onClick={startBuild}>Build dataset</Button>
                  </>
                )}
                {failedBuild && <p role="alert" className="text-sm">The last build “{failedBuild.name}” failed: {failedBuild.error ?? "unknown reason"}.</p>}
                {buildMsg && <p role="status" className="text-sm">{buildMsg}</p>}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">Collection is Off for this project. <Link className="underline" href="/settings">Turn it on in Settings</Link>, let some traffic arrive, then build here. Or add your own file.</p>
            )}
          </div>
          <div className="flex flex-col gap-3" data-testid="upload-here">
            <h3 className="text-sm font-medium">Add my own file</h3>
            <p className="text-sm text-muted-foreground">A .jsonl file, one chat per line: <code>{`{"messages":[{"role":"user","content":"…"},{"role":"assistant","content":"…"}]}`}</code>. The last assistant message is the answer to learn. Up to 5,000 lines and 5 MB. We do not mask personal data in your own file: check it first.</p>
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">File</span>
              <input type="file" accept=".jsonl,.json,.txt" aria-label="Training file" className="text-sm" onChange={(e) => void pickFile(e.target.files?.[0])} />
            </label>
            <TextInput label="Dataset name" value={upName} onChange={setUpName} className="max-w-xs" />
            <Button className="self-start" variant="outline" disabled={pending || !upFile} onClick={sendUpload}>Add file as training dataset</Button>
            {upErr && <p role="alert" className="text-sm font-medium">{upErr}</p>}
            {upErrors.length > 0 && <ul className="list-disc pl-5 text-sm" data-testid="upload-errors">{upErrors.map((e) => <li key={`${e.line}-${e.message}`}>{e.line > 0 ? `Line ${e.line}: ` : ""}{e.message}</li>)}</ul>}
          </div>
        </CardContent>
      </Card>

      {!dataset ? null : (
      <>
      <Card>
        <CardHeader><CardTitle>2. What do you want?</CardTitle><CardDescription>This decides which base model we recommend.</CardDescription></CardHeader>
        <CardContent>
          <fieldset className="grid gap-2 sm:grid-cols-3">
            <legend className="sr-only">Goal</legend>
            {GOALS.map(([id, label, hint]) => (
              <label key={id} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm has-[:checked]:border-foreground">
                <input type="radio" name="goal" className="mt-1" checked={f.goal === id} onChange={() => set({ goal: id as Goal })} />
                <span className="flex flex-col"><span className="font-medium">{label}</span><span className="text-muted-foreground">{hint}</span></span>
              </label>
            ))}
          </fieldset>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>3. Base model</CardTitle><CardDescription>The open-source model we train. Models that do not fit your dataset are shown with the reason.</CardDescription></CardHeader>
        <CardContent>
          <fieldset className="flex flex-col gap-2">
            <legend className="sr-only">Base model</legend>
            {ranked.map((r) => (
              <label key={r.model.id} aria-disabled={!r.fits} className={`flex items-start gap-3 rounded-lg border p-3 text-sm has-[:checked]:border-foreground ${r.fits ? "cursor-pointer" : "opacity-70"}`} data-testid="base-model-option" data-fits={r.fits}>
                <input type="radio" name="base" className="mt-1" disabled={!r.fits} checked={baseId === r.model.id} onChange={() => { setBaseManual(true); set({ baseId: r.model.id }); }} />
                <span className="flex flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2"><span className="font-medium">{r.model.display_name}</span>
                    {r.recommended && <Badge>Recommended</Badge>}
                    {!r.fits && <Badge variant="outline">Does not fit</Badge>}
                  </span>
                  <span className="text-muted-foreground">{r.model.hf_repo}{r.model.params_b ? ` · ${Number(r.model.params_b).toLocaleString("en-US", { maximumFractionDigits: 1 })}B` : ""}{r.model.context_length ? ` · ${r.model.context_length.toLocaleString("en-US")} tokens of context` : ""}{r.model.license ? ` · ${r.model.license}` : ""}</span>
                  {r.fits && r.reasons.length > 0 && <span className="text-muted-foreground">Why: {r.reasons.join("; ")}.</span>}
                  {!r.fits && <span>Does not fit: {r.problems.join("; ")}.</span>}
                  {r.fits && dataset && <span className="text-muted-foreground">Suggested training price about ${trainingEstimate(r.model, dataset.stats.trainExamples).toFixed(2)} for this dataset (our quote is the final price).</span>}
                </span>
              </label>
            ))}
            {ranked.length > 0 && !recommended && <p className="text-sm">No base model fits this dataset yet. Build one with more (or fewer) examples on the Training data page.</p>}
          </fieldset>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>4. Details</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-4">
          <SimpleSelect label="The model it will replace (it also answers if the new model is unavailable)" value={f.sourceModel} onChange={(v) => set({ sourceModel: v })} items={sourceModels.map((m) => [m, m] as const)} />
          <TextInput label="Name of your model" value={f.name} onChange={(v) => { setNameManual(true); set({ name: v.toLowerCase() }); }} hint="Lowercase letters, digits, . _ - (it becomes the model name, with -v1 added; a new version later becomes -v2)." className="max-w-md" />
          <TextAreaInput label="Anything we should know? (optional)" value={f.note} onChange={(v) => set({ note: v })} />
        </CardContent>
      </Card>

      {savings && (
        <Card data-testid="savings">
          <CardHeader><CardTitle>What it could save</CardTitle><CardDescription>Your last 30 days on {f.sourceModel}, priced on the chosen base model. An estimate: it assumes the same traffic.</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm"><p className="font-medium">{savingsHeadline(savings)}</p>{savingsDetail(savings) && <p className="text-muted-foreground">{savingsDetail(savings)}</p>}</CardContent>
        </Card>
      )}

      <Card data-testid="review">
        <CardHeader><CardTitle>Review</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          <p>
            Train <strong>{chosen ? chosen.model.display_name : "(choose a base model)"}</strong> on <strong>{dataset?.name} v{dataset?.version}</strong> ({dataset?.stats.trainExamples.toLocaleString("en-US")} examples)
            as <strong>{f.name || "…"}</strong>, to replace <strong>{f.sourceModel}</strong>. You are not charged for sending this request. We reply with a price and you decide.
          </p>
          <div className="flex gap-2">
            <Button disabled={pending || !chosen} onClick={submit}>Send request</Button>
            <Button variant="ghost" asChild><Link href="/own-models">Cancel</Link></Button>
          </div>
        </CardContent>
      </Card>
      </>
      )}
    </div>
  );
}
