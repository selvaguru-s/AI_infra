import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

vi.mock("server-only", () => ({}));

import { parseDatasetFilter } from "./dataset-filter";
import { sampleFromLogs, saveDataset } from "./dataset-store";

// Module 3.8a integration: real Supabase (RLS, guards) + real ClickHouse. Opt-in because it writes test data:
//   DATASET_IT=1 SUPABASE_URL=... SUPABASE_PUBLISHABLE_KEY=... SUPABASE_SECRET_KEY=... npx vitest run src/lib/dataset-store.integration.test.ts
const ON = process.env.DATASET_IT === "1" && !!process.env.SUPABASE_URL && !!process.env.SUPABASE_SECRET_KEY;
const SB = (process.env.SUPABASE_URL ?? "").replace(/\/$/, "");
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY ?? "", SEC = process.env.SUPABASE_SECRET_KEY ?? "";
const CH = process.env.CLICKHOUSE_URL ?? "http://localhost:8123";
const EMAIL = "dataset-it@gateway.local", PASSWORD = "E2e-Passw0rd-fixed-9x";

async function chExec(sql: string, body?: string) {
  const res = await fetch(`${CH}/?query=${encodeURIComponent(sql)}`, { method: "POST", body });
  if (!res.ok) throw new Error(`ClickHouse ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.text()).trim();
}
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
const rid = (n: number) => `req_${n.toString(16).padStart(24, "0")}`;

describe.skipIf(!ON)("datasets sampled from stored request bodies", () => {
  let sb: SupabaseClient, orgId = "", projectId = "";
  const otherOrg = crypto.randomUUID(), otherProject = crypto.randomUUID();
  const mine = new Set<string>(), errors = new Set<string>(), mini = new Set<string>(), acme = new Set<string>();

  beforeAll(async () => {
    await fetch(`${SB}/auth/v1/admin/users`, { method: "POST", headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: PASSWORD, email_confirm: true }) });
    sb = createClient(SB, PUB, { auth: { persistSession: false }, realtime: { transport: class {} as never } }); // Node 20 has no WebSocket; realtime is not used here
    const { error } = await sb.auth.signInWithPassword({ email: EMAIL, password: PASSWORD });
    if (error) throw error;
    const { data: m } = await sb.from("org_members").select("org_id").eq("role", "owner").limit(1);
    orgId = m![0].org_id;
    const { data: p } = await sb.from("projects").insert({ org_id: orgId, name: `dataset-it-${Date.now()}` }).select("id").single();
    projectId = p!.id;
    await sb.from("orgs").update({ store_bodies: true }).eq("id", orgId);

    const now = Date.now();
    const reqs: unknown[] = [], bodies: unknown[] = [];
    const add = (i: number, org: string, project: string, o: { api?: string; status?: number; model?: string; tags?: Record<string, string>; truncated?: boolean; answer?: boolean }) => {
      const api = o.api ?? "chat", id = rid(i), model = o.model ?? "gpt-5-mini";
      reqs.push({ request_id: id, created_at: fmt(new Date(now - i * 1000)), org_id: org, project_id: project, key_id: crypto.randomUUID(), key_prefix: "gw_live_dsit", api, model_requested: model, model, provider: "openai",
        credential_source: "platform", status: o.status ?? 200, prompt_tokens: 10, completion_tokens: 5, cost_usd: "0.00001000", latency_ms: 20, attempts: 1, cache: "miss", tags: o.tags ?? {}, source: "app" });
      const q = api === "chat" ? { model, messages: [{ role: "system", content: "Be brief." }, { role: "user", content: `question ${i}` }] } : { model, system: "Be brief.", messages: [{ role: "user", content: [{ type: "text", text: `question ${i}` }] }] };
      const a = api === "chat" ? { choices: [{ message: { role: "assistant", content: `answer ${i}` } }] } : { content: [{ type: "text", text: `answer ${i}` }] };
      bodies.push({ request_id: id, created_at: fmt(new Date(now - i * 1000)), org_id: org, project_id: project, request_body: JSON.stringify(q), response_body: o.answer === false ? "" : JSON.stringify(a), truncated: !!o.truncated });
    };
    let i = 1;
    for (let k = 0; k < 600; k++, i++) { add(i, orgId, projectId, { model: k % 3 === 0 ? "gpt-5-mini" : "claude-haiku-5-5", tags: k % 10 === 0 ? { customer: "acme" } : {} }); mine.add(rid(i)); if (k % 3 === 0) mini.add(rid(i)); if (k % 10 === 0) acme.add(rid(i)); }
    for (let k = 0; k < 30; k++, i++) { add(i, orgId, projectId, { api: "messages" }); mine.add(rid(i)); mini.add(rid(i)); }
    for (let k = 0; k < 20; k++, i++) add(i, orgId, projectId, { truncated: true }); // cut short: never sampled
    for (let k = 0; k < 20; k++, i++) add(i, orgId, projectId, { answer: false }); // streamed: no stored answer
    for (let k = 0; k < 30; k++, i++) { add(i, orgId, projectId, { status: 500 }); errors.add(rid(i)); }
    for (let k = 0; k < 50; k++, i++) add(i, otherOrg, otherProject, {}); // another tenant's traffic
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", reqs.map((r) => JSON.stringify(r)).join("\n"));
    await chExec("INSERT INTO gateway.request_bodies SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", bodies.map((r) => JSON.stringify(r)).join("\n"));
  }, 60_000);

  afterAll(async () => {
    if (projectId) await sb.from("projects").delete().eq("id", projectId); // cascades datasets and items
    for (const org of [orgId, otherOrg]) {
      if (!org) continue;
      for (const t of ["requests", "request_bodies", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${org}' SETTINGS mutations_sync = 2`).catch(() => {});
    }
  }, 60_000);

  const filter = (o: Record<string, unknown> = {}) => { const r = parseDatasetFilter({ seed: 11, ...o }); if (!r.ok) throw new Error(r.error); return r.filter; };

  it("samples 500 usable requests of this project only, never truncated, errored or another tenant's", async () => {
    const { items, skipped } = await sampleFromLogs(orgId, projectId, filter({ size: 500 }), null);
    expect(items).toHaveLength(500);
    expect(skipped).toBe(0);
    expect(new Set(items.map((x) => x.source_request_id)).size).toBe(500);
    for (const it of items) { expect(mine.has(it.source_request_id!)).toBe(true); expect(it.original_answer).toMatch(/^answer \d+$/); }
  });

  it("is repeatable for a seed and different for another", async () => {
    const ids = async (seed: number) => (await sampleFromLogs(orgId, projectId, filter({ size: 50, seed }), null)).items.map((x) => x.source_request_id).join();
    expect(await ids(5)).toBe(await ids(5));
    expect(await ids(5)).not.toBe(await ids(6));
  });

  it("filters by model, tag and status", async () => {
    const m = await sampleFromLogs(orgId, projectId, filter({ size: 1000, model: "gpt-5-mini" }), null);
    expect(m.items).toHaveLength(mini.size);
    expect(m.items.every((x) => mini.has(x.source_request_id!))).toBe(true);
    const t = await sampleFromLogs(orgId, projectId, filter({ size: 1000, tag: "customer=acme" }), null);
    expect(new Set(t.items.map((x) => x.source_request_id))).toEqual(acme);
    const e = await sampleFromLogs(orgId, projectId, filter({ size: 1000, status: "error" }), null);
    expect(new Set(e.items.map((x) => x.source_request_id))).toEqual(errors);
    const all = await sampleFromLogs(orgId, projectId, filter({ size: 1000, status: "any" }), null);
    expect(all.items).toHaveLength(mine.size + errors.size);
  });

  it("restricts to rated requests when feedback ids are given, and to nothing when none are rated", async () => {
    const pick = [...mine].slice(0, 7);
    const r = await sampleFromLogs(orgId, projectId, filter({ size: 100 }), pick);
    expect(new Set(r.items.map((x) => x.source_request_id))).toEqual(new Set(pick));
    expect((await sampleFromLogs(orgId, projectId, filter({ size: 100 }), [])).items).toHaveLength(0);
  });

  it("a tenant cannot sample another org's project", async () => {
    expect((await sampleFromLogs(orgId, otherProject, filter({ size: 100 }), null)).items).toHaveLength(0);
    expect((await sampleFromLogs(otherOrg, projectId, filter({ size: 100 }), null)).items).toHaveLength(0);
  });

  it("saves a 500-item dataset through RLS and re-reads it", async () => {
    const { items } = await sampleFromLogs(orgId, projectId, filter({ size: 500 }), null);
    const saved = await saveDataset(sb, { orgId, projectId, name: "it-500", source: { kind: "logs", size: 500 }, items });
    expect(saved).toMatchObject({ ok: true, count: 500 });
    if (!saved.ok) return;
    const { data: d } = await sb.from("datasets").select("size, version, frozen, source").eq("id", saved.datasetId).single();
    expect(d).toMatchObject({ size: 500, version: 1, frozen: false });
    const { count } = await sb.from("dataset_items").select("id", { count: "exact", head: true }).eq("dataset_id", saved.datasetId);
    expect(count).toBe(500);
    const { data: back } = await sb.from("dataset_items").select("input_messages, original_answer, source_request_id").eq("dataset_id", saved.datasetId).limit(3);
    for (const b of back!) { expect(b.input_messages[0].role).toBe("system"); expect(b.original_answer).toMatch(/^answer /); expect(mine.has(b.source_request_id)).toBe(true); }
    // the same name again is refused with a helpful message, and nothing half-built is left behind
    const again = await saveDataset(sb, { orgId, projectId, name: "it-500", source: {}, items: items.slice(0, 2) });
    expect(again).toMatchObject({ ok: false });
    const { count: n } = await sb.from("datasets").select("id", { count: "exact", head: true }).eq("project_id", projectId).eq("name", "it-500");
    expect(n).toBe(1);
    // a new version copies everything; the original can be frozen and then refuses edits
    const { data: v2 } = await sb.rpc("dataset_new_version", { p_dataset: saved.datasetId });
    const { data: d2 } = await sb.from("datasets").select("size, version, parent_id").eq("id", v2).single();
    expect(d2).toMatchObject({ size: 500, version: 2, parent_id: saved.datasetId });
    await sb.from("datasets").update({ frozen: true }).eq("id", saved.datasetId);
    const { error } = await sb.from("dataset_items").update({ label: "x" }).eq("dataset_id", saved.datasetId);
    expect(error?.message).toMatch(/frozen/);
  }, 120_000);
});
