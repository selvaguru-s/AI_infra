import { NextResponse, type NextRequest } from "next/server";
import { getContext } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import { EXPORT_LIMIT, parseSampleFilters, toJsonl } from "@/lib/training-samples";
import { exportRows, thumbIds } from "@/lib/training-store";

// JSONL download of the current filter in the OpenAI chat fine-tuning format (at most EXPORT_LIMIT samples). Same rules as the page:
// the org and the project come from the session. The text is already masked.
export async function GET(request: NextRequest) {
  const ctx = await getContext();
  if (!can(ctx.role, "logs.view")) return new NextResponse("Forbidden", { status: 403 });
  if (!ctx.project) return new NextResponse("Select a project first.", { status: 400 });
  const f = parseSampleFilters(Object.fromEntries(request.nextUrl.searchParams.entries()));
  const supabase = await createClient();
  const rows = await exportRows(ctx.org.id, ctx.project.id, f, await thumbIds(supabase, ctx.project.id, f.thumbs));
  const { text, lines, skipped } = toJsonl(rows);
  return new NextResponse(text, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="training-${ctx.project.name.replace(/[^A-Za-z0-9_-]+/g, "-")}-${new Date().toISOString().slice(0, 10)}.jsonl"`,
      "Cache-Control": "no-store",
      "x-sample-count": String(lines),
      "x-sample-skipped": String(skipped),
      "x-sample-limit": String(EXPORT_LIMIT),
    },
  });
}
