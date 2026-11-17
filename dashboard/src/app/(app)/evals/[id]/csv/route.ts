import { NextResponse } from "next/server";
import { csvHeader, csvLine, type CsvRow } from "@/lib/eval-report";
import { questionOf } from "@/lib/datasets";
import type { ItemMessage } from "@/lib/dataset-filter";
import { createClient } from "@/lib/supabase/server";

// Module 3.9d: every result of a run as CSV. Row-level security decides what the signed-in user may read; a run of another
// organization simply is not found.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE = 1000;

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return new NextResponse("Not found", { status: 404 });
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return new NextResponse("Sign in first", { status: 401 });
  const { data: run } = await supabase.from("eval_runs").select("id, dataset_id, name").eq("id", id).maybeSingle();
  if (!run) return new NextResponse("Not found", { status: 404 });

  const items = new Map<string, { q: string; original: string | null; expected: string | null }>();
  for (let off = 0; ; off += PAGE) {
    const { data } = await supabase.from("dataset_items").select("id, input_messages, original_answer, expected_answer").eq("dataset_id", run.dataset_id).order("created_at").order("id").range(off, off + PAGE - 1);
    for (const i of (data ?? []) as { id: string; input_messages: ItemMessage[]; original_answer: string | null; expected_answer: string | null }[]) items.set(i.id, { q: questionOf(i.input_messages), original: i.original_answer, expected: i.expected_answer });
    if ((data ?? []).length < PAGE) break;
  }
  const lines: string[] = [csvHeader()];
  for (let off = 0; ; off += PAGE) {
    const { data } = await supabase.from("eval_results")
      .select("item_id, model, score, verdict, reason, answer, error, judge_error, cost_usd, judge_cost_usd, latency_ms, prompt_tokens, completion_tokens, request_id")
      .eq("run_id", id).order("created_at").order("id").range(off, off + PAGE - 1);
    for (const r of (data ?? []) as Record<string, unknown>[]) {
      const it = items.get(r.item_id as string);
      lines.push(csvLine({ ...r, question: it?.q ?? "", original_answer: it?.original ?? "", expected_answer: it?.expected ?? "" } as CsvRow));
    }
    if ((data ?? []).length < PAGE) break;
  }
  return new NextResponse(lines.join("\n") + "\n", {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="evaluation-${id.slice(0, 8)}.csv"`, "Cache-Control": "no-store" },
  });
}
