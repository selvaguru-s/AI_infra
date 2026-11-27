import { NextResponse, type NextRequest } from "next/server";
import { exportFileName, toJsonl, type ExportExample } from "@/lib/own-models";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Download of a request's training or held-out examples as JSONL (OpenAI chat fine-tuning format). POST only: every call writes an audit row,
// so it must not be triggered by a link, a prefetch or another site. It runs AS THE OPERATOR: the database function checks is_platform_admin()
// (42501 for anyone else), allows only quoted/accepted/training requests, and records who downloaded what.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const form = await request.formData();
  const part = form.get("part");
  if (!UUID.test(id) || (part !== "train" && part !== "held_out")) return new NextResponse("Bad request", { status: 400 });
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_export_training_dataset", { p_request: id, p_part: part });
  if (error) {
    const status = error.code === "42501" ? 403 : error.code === "P0002" ? 404 : error.code === "P0001" ? 409 : 400;
    return new NextResponse(status === 403 ? "Forbidden" : error.message, { status });
  }
  const { data: info } = await supabase.rpc("platform_get_own_model", { p_request: id });
  const name = (info as { request?: { name?: string } } | null)?.request?.name ?? "dataset";
  const { text, lines, skipped } = toJsonl((data ?? []) as ExportExample[]);
  return new NextResponse(text, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="${exportFileName(name, part)}"`,
      "Cache-Control": "no-store",
      "x-example-count": String(lines),
      "x-example-skipped": String(skipped),
    },
  });
}
