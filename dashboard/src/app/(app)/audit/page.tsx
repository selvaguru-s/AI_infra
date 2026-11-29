import { AuditView, type AuditEntry } from "@/components/audit-view";
import { actorLabel, AUDIT_AREAS, AUDIT_PAGE_SIZE, describeAction, describeDetails, HIDE_AUTO_FILTER, parseAuditFilters, parseBefore, type AuditRow } from "@/lib/audit";
import { requireCap } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

// Phase 4 P1: the organization's audit log. Read as the signed-in user: RLS (audit_log_select) lets only owners and admins
// of this organization see its rows; the page cap "org.settings" is the same two roles and only hides the link.
export default async function AuditPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireCap("org.settings");
  const sp = await searchParams;
  const filters = parseAuditFilters(sp);
  const before = parseBefore(sp.before);
  const supabase = await createClient();

  let q = supabase.from("audit_log").select("id, actor, action, target_type, target_id, metadata, ts")
    .eq("org_id", ctx.org.id)
    .gte("ts", new Date(Date.now() - filters.days * 86_400_000).toISOString())
    .order("id", { ascending: false })
    .limit(AUDIT_PAGE_SIZE + 1);
  if (filters.area) q = q.in("target_type", [...AUDIT_AREAS[filters.area].types]);
  if (filters.who === "system") q = q.is("actor", null);
  else if (filters.who) q = q.eq("actor", filters.who);
  if (!filters.auto) q = q.or(HIDE_AUTO_FILTER); // old worker bookkeeping rows (see migration 20261129000001)
  if (before) q = q.lt("id", before);

  const [{ data, error }, { data: members }] = await Promise.all([q, supabase.rpc("list_org_members", { p_org: ctx.org.id })]);
  const rows = ((data ?? []) as AuditRow[]);
  const page = rows.slice(0, AUDIT_PAGE_SIZE);
  const emails = new Map(((members ?? []) as { user_id: string; email: string }[]).map((m) => [m.user_id, m.email]));
  const entries: AuditEntry[] = page.map((r) => ({
    id: r.id, ts: r.ts, who: actorLabel(r.actor, r.action, emails), what: describeAction(r), details: describeDetails(r),
  }));

  return (
    <AuditView
      entries={entries}
      next={rows.length > AUDIT_PAGE_SIZE ? String(page[page.length - 1].id) : null}
      isFirstPage={!before}
      filters={filters}
      people={[...emails.entries()].map(([id, email]) => ({ id, email })).sort((a, b) => a.email.localeCompare(b.email))}
      error={error ? "The audit log could not be loaded right now. Try again in a moment." : null}
    />
  );
}
