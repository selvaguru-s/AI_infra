import { SecurityReviewView } from "@/components/security-review-view";
import { requireCap } from "@/lib/data";
import { EVENT_DAYS, type EventDays } from "@/lib/security-events-shape";
import { REPORTABLE, suggestThreshold, type LabelRow } from "@/lib/security-review";
import { loadFindings, type FindingRow, type SilencedRow } from "@/lib/security-review-store";
import { createClient } from "@/lib/supabase/server";

// Phase 4 G16: the review queue. Owners and admins say whether what a guardrail found was right. Findings come from ClickHouse (kinds and counts, never request
// text); labels are read as the signed-in user (RLS: owners and admins of this organization only) and written through database functions.
const CURRENT_THRESHOLD: Record<string, number> = { injection: 0.89, harm: 0.5 }; // the defaults the gateway uses until a project sets its own (docs/security/*-benchmark.md)

export default async function SecurityReviewPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireCap("org.settings");
  const sp = await searchParams;
  const d = Number(Array.isArray(sp.days) ? sp.days[0] : sp.days);
  const days = ((EVENT_DAYS as readonly number[]).includes(d) ? d : 30) as EventDays;
  const g = Array.isArray(sp.guardrail) ? sp.guardrail[0] : sp.guardrail;
  const guardrail = g && (REPORTABLE as readonly string[]).includes(g) ? g : null;
  const supabase = await createClient();
  let findings: FindingRow[] | null = null;
  try { findings = await loadFindings(ctx.org.id, days, guardrail); } catch { findings = null; }
  const { data } = await supabase.from("security_labels").select("id, request_id, guardrail, finding, source, stage, action, score, verdict, note, created_at").eq("org_id", ctx.org.id).order("created_at", { ascending: false }).limit(5000);
  const labels = (data ?? []) as LabelRow[];
  const { data: sup } = await supabase.from("security_suppressions").select("id, project_id, guardrail, label, note, created_at, expires_at").eq("org_id", ctx.org.id).order("created_at", { ascending: false }).limit(200);
  const suggestions = Object.keys(CURRENT_THRESHOLD).map((id) => ({ guardrail: id, current: CURRENT_THRESHOLD[id], s: suggestThreshold(labels.filter((l) => l.guardrail === id), CURRENT_THRESHOLD[id]) }));
  return <SecurityReviewView silenced={(sup ?? []) as SilencedRow[]} findings={findings} labels={labels} suggestions={suggestions} days={days} guardrail={guardrail} />;
}
