import { LogsView } from "@/components/logs-view";
import { requireCap } from "@/lib/data";
import { filterOptions, parseFilters, queryLogs } from "@/lib/logs";
import { can } from "@/lib/roles";

export default async function LogsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireCap("logs.view");
  const sp = await searchParams;
  const filters = parseFilters(sp);
  const before = typeof sp.before === "string" ? sp.before : null;
  let data: Awaited<ReturnType<typeof queryLogs>> | null = null;
  let options = { models: [] as string[], keys: [] as string[], providers: [] as string[] };
  let error: string | null = null;
  try {
    [data, options] = await Promise.all([queryLogs(ctx.org.id, ctx.project?.id ?? null, filters, before), filterOptions(ctx.org.id, ctx.project?.id ?? null, filters)]);
  } catch {
    error = "The log store is not reachable right now. Try again in a moment.";
  }
  const { before: _b, ...rest } = sp; // eslint-disable-line @typescript-eslint/no-unused-vars
  return (
    <LogsView
      rows={data?.rows ?? []}
      next={data?.next ?? null}
      filters={filters}
      options={options}
      error={error}
      projectName={ctx.project?.name ?? null}
      canSettings={can(ctx.role, "org.settings")}
      baseQuery={new URLSearchParams(Object.entries(rest).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : []))).toString()}
      isFirstPage={!before}
    />
  );
}
