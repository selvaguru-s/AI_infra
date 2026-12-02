import { NextResponse, type NextRequest } from "next/server";
import { getContext } from "@/lib/data";
import { can } from "@/lib/roles";
import { parseEventFilters } from "@/lib/security-events-shape";
import { exportSecurityEvents } from "@/lib/security-export";

// CSV of the security events of the current filter (max 50,000 rows). Owners and admins only, like the page; the organization comes from the session.
export async function GET(request: NextRequest) {
  const ctx = await getContext();
  if (!can(ctx.role, "org.settings")) return new NextResponse("Forbidden", { status: 403 });
  const f = parseEventFilters(Object.fromEntries(request.nextUrl.searchParams.entries()));
  let csv: string;
  try { csv = await exportSecurityEvents(ctx.org.id, ctx.project?.id ?? null, f); } catch { return new NextResponse("The events could not be read right now. Try again in a moment.", { status: 503 }); }
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="security-events-${new Date().toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
