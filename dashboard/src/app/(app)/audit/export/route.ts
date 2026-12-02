import { NextResponse, type NextRequest } from "next/server";
import { AUDIT_EXPORT_LIMIT, auditCsv } from "@/lib/audit-export";
import { AUDIT_AREAS, HIDE_AUTO_FILTER, parseAuditFilters, type AuditRow } from "@/lib/audit";
import { getContext } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

// CSV of the audit log of the current filter (max 50,000 rows). Read as the signed-in user, so RLS decides what is visible (owners and admins of the organization).
export async function GET(request: NextRequest) {
  const ctx = await getContext();
  if (!can(ctx.role, "org.settings")) return new NextResponse("Forbidden", { status: 403 });
  const filters = parseAuditFilters(Object.fromEntries(request.nextUrl.searchParams.entries()));
  const supabase = await createClient();
  const since = new Date(Date.now() - filters.days * 86_400_000).toISOString();
  const rows: AuditRow[] = [];
  const PAGE = 1000;
  for (let from = 0; rows.length < AUDIT_EXPORT_LIMIT; from += PAGE) {
    let q = supabase.from("audit_log").select("id, actor, action, target_type, target_id, metadata, ts").eq("org_id", ctx.org.id).gte("ts", since).order("id", { ascending: false }).range(from, from + PAGE - 1);
    if (filters.area) q = q.in("target_type", [...AUDIT_AREAS[filters.area].types]);
    if (filters.who === "system") q = q.is("actor", null);
    else if (filters.who) q = q.eq("actor", filters.who);
    if (!filters.auto) q = q.or(HIDE_AUTO_FILTER);
    const { data, error } = await q;
    if (error) return new NextResponse("The audit log could not be read right now. Try again in a moment.", { status: 503 });
    rows.push(...((data ?? []) as AuditRow[]));
    if (!data || data.length < PAGE) break;
  }
  const { data: members } = await supabase.rpc("list_org_members", { p_org: ctx.org.id });
  const emails = new Map(((members ?? []) as { user_id: string; email: string }[]).map((m) => [m.user_id, m.email]));
  return new NextResponse(auditCsv(rows.slice(0, AUDIT_EXPORT_LIMIT), emails), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
