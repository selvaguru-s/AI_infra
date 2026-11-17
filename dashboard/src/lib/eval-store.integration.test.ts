import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

vi.mock("server-only", () => ({}));

import { createRun, estimateRun, loadPrices, loadStats } from "./eval-store";
import { saveDataset } from "./dataset-store";

// Module 3.9a integration: real Supabase (RLS, freezing guard, tenant prices from model_catalog). Opt-in because it writes test data:
//   DATASET_IT=1 SUPABASE_URL=... SUPABASE_PUBLISHABLE_KEY=... SUPABASE_SECRET_KEY=... npx vitest run src/lib/eval-store.integration.test.ts
const ON = process.env.DATASET_IT === "1" && !!process.env.SUPABASE_URL && !!process.env.SUPABASE_SECRET_KEY;
const SB = (process.env.SUPABASE_URL ?? "").replace(/\/$/, "");
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY ?? "", SEC = process.env.SUPABASE_SECRET_KEY ?? "";
const EMAIL = "dataset-it@gateway.local", PASSWORD = "E2e-Passw0rd-fixed-9x";

describe.skipIf(!ON)("evaluation runs: estimate and creation", () => {
  let sb: SupabaseClient, orgId = "", projectId = "", datasetId = "", emptyId = "";

  beforeAll(async () => {
    await fetch(`${SB}/auth/v1/admin/users`, { method: "POST", headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: PASSWORD, email_confirm: true }) });
    sb = createClient(SB, PUB, { auth: { persistSession: false }, realtime: { transport: class {} as never } });
    const { error } = await sb.auth.signInWithPassword({ email: EMAIL, password: PASSWORD });
    if (error) throw error;
    const { data: m } = await sb.from("org_members").select("org_id").eq("role", "owner").limit(1);
    orgId = m![0].org_id;
    const { data: p } = await sb.from("projects").insert({ org_id: orgId, name: `eval-it-${Date.now()}` }).select("id").single();
    projectId = p!.id;
    const items = Array.from({ length: 20 }, (_, i) => ({ input_messages: [{ role: "user", content: `Question number ${i} about refunds and shipping?` }], original_answer: `Answer ${i}: please contact support with your order number.`, source_request_id: null, expected_answer: i % 2 ? "Contact support." : null }));
    const a = await saveDataset(sb, { orgId, projectId, name: "eval-it", source: { kind: "upload" }, items });
    if (!a.ok) throw new Error(a.error);
    datasetId = a.datasetId;
    const b = await saveDataset(sb, { orgId, projectId, name: "eval-empty", source: { kind: "upload" }, items: items.slice(0, 1) });
    if (!b.ok) throw new Error(b.error);
    emptyId = b.datasetId;
    await sb.from("dataset_items").update({ included: false }).eq("dataset_id", emptyId);
  }, 60_000);

  afterAll(async () => {
    if (projectId) await sb.from("projects").delete().eq("id", projectId); // cascades runs, datasets, items
  }, 60_000);

  it("reads dataset sizes through dataset_stats (included items only)", async () => {
    const s = await loadStats(sb, datasetId);
    expect(s).toMatchObject({ items: 20, answers: 20, messages: 20 });
    expect(s!.answerChars).toBeGreaterThan(0);
    expect(s!.expectedChars).toBe(10 * "Contact support.".length);
    expect((await loadStats(sb, emptyId))!.items).toBe(0);
  });

  it("reads the tenant's prices (with markup) for chat models and refuses unknown ones", async () => {
    const ok = await loadPrices(sb, orgId, ["gpt-5-mini", "claude-haiku-5-5"]);
    expect(ok.ok).toBe(true);
    if (ok.ok) for (const p of ok.prices) { expect(p.inputPrice).toBeGreaterThan(0); expect(p.outputPrice).toBeGreaterThan(0); }
    const bad = await loadPrices(sb, orgId, ["gpt-5-mini", "no-such-model"]);
    expect(bad).toMatchObject({ ok: false });
    const emb = await loadPrices(sb, orgId, ["text-embedding-3-small"]);
    expect(emb.ok).toBe(false); // not a chat model
  });

  it("estimates a run: more candidates cost more, the judge is included", async () => {
    const setup = { datasetId, candidates: ["gpt-5-mini"], judgeModel: "gpt-5-mini", rubricKind: "correctness", compareOriginal: true };
    const one = await estimateRun(sb, orgId, setup);
    const two = await estimateRun(sb, orgId, { ...setup, candidates: ["gpt-5-mini", "claude-haiku-5-5"] });
    expect(one.ok && two.ok).toBe(true);
    if (!one.ok || !two.ok) return;
    expect(one.estimate.items).toBe(20);
    expect(one.estimate.calls).toBe(40);
    expect(two.estimate.calls).toBe(80);
    expect(two.estimate.totalUsd).toBeGreaterThan(one.estimate.totalUsd);
    expect(one.estimate.judge.usd).toBeGreaterThan(0);
    expect(one.estimate.highUsd).toBeGreaterThan(one.estimate.lowUsd);
  });

  it("refuses bad setups with a reason", async () => {
    const base = { datasetId, candidates: ["gpt-5-mini"], judgeModel: "gpt-5-mini", rubricKind: "correctness", compareOriginal: true };
    expect(await estimateRun(sb, orgId, { ...base, candidates: [] })).toMatchObject({ ok: false });
    expect(await estimateRun(sb, orgId, { ...base, candidates: ["gpt-5-mini", "gpt-5-mini"] })).toMatchObject({ ok: false });
    expect(await estimateRun(sb, orgId, { ...base, rubricKind: "custom", rubricText: "short" })).toMatchObject({ ok: false });
    expect(await estimateRun(sb, orgId, { ...base, datasetId: emptyId })).toMatchObject({ ok: false, error: expect.stringMatching(/no items marked/) });
  });

  it("creates a queued run, freezes the dataset, stores the estimate and a cost cap", async () => {
    const before = await sb.from("datasets").select("frozen").eq("id", datasetId).single();
    expect(before.data!.frozen).toBe(false);
    const r = await createRun(sb, { orgId, projectId, name: "first", setup: { datasetId, candidates: ["gpt-5-mini", "claude-haiku-5-5"], judgeModel: "gpt-5-mini", rubricKind: "custom", rubricText: "Judge whether the answer is polite and complete.", compareOriginal: true } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { data: run } = await sb.from("eval_runs").select("status, progress_total, progress_done, max_cost_usd, estimate, rubric_kind, rubric_text, candidates").eq("id", r.runId).single();
    expect(run).toMatchObject({ status: "queued", progress_total: 40, progress_done: 0, rubric_kind: "custom", candidates: ["gpt-5-mini", "claude-haiku-5-5"] });
    expect(Number(run!.max_cost_usd)).toBeCloseTo(Math.round(r.estimate.highUsd * 1.5 * 10000) / 10000, 4);
    expect((run!.estimate as { totalUsd: number }).totalUsd).toBeCloseTo(r.estimate.totalUsd, 10);
    const after = await sb.from("datasets").select("frozen, frozen_at").eq("id", datasetId).single();
    expect(after.data!.frozen).toBe(true);
    const edit = await sb.from("dataset_items").update({ label: "x" }).eq("dataset_id", datasetId);
    expect(edit.error?.message).toMatch(/frozen/);
    // asking for cancellation works; the setup cannot be edited by a tenant
    expect((await sb.from("eval_runs").update({ cancel_requested: true }).eq("id", r.runId).select("id")).data).toHaveLength(1);
    expect((await sb.from("eval_runs").update({ status: "done" }).eq("id", r.runId)).error).not.toBeNull();
    // a second run on the same (frozen) dataset is fine
    const r2 = await createRun(sb, { orgId, projectId, name: "", setup: { datasetId, candidates: ["gpt-5-mini"], judgeModel: "gpt-5-mini", rubricKind: "helpfulness", compareOriginal: false }, maxCostUsd: 0.5 });
    expect(r2).toMatchObject({ ok: true, maxCostUsd: 0.5 });
    // a running run cannot be deleted by a tenant, and its dataset cannot be deleted while runs exist
    expect((await sb.from("eval_runs").delete().eq("id", r.runId).select("id")).data).toHaveLength(0);
    expect((await sb.from("datasets").delete().eq("id", datasetId)).error).not.toBeNull();
  }, 60_000);
});
