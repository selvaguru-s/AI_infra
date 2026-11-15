import { NextResponse, type NextRequest } from "next/server";
import { getContext } from "@/lib/data";
import { exportCsv, parseFilters } from "@/lib/logs";
import { can } from "@/lib/roles";

// CSV export of the current filter (max 50,000 rows). Same rules as the page: the org comes from the session.
export async function GET(request: NextRequest) {
  const ctx = await getContext();
  if (!can(ctx.role, "logs.view")) return new NextResponse("Forbidden", { status: 403 });
  const sp = Object.fromEntries(request.nextUrl.searchParams.entries());
  const f = parseFilters(sp);
  const csv = await exportCsv(ctx.org.id, ctx.project?.id ?? null, f);
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="requests-${new Date().toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
