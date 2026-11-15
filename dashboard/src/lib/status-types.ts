// Shape of GET <gateway>/status.json (internal/status in the gateway). Public data: provider/model names and counts only.
export type Level = "operational" | "degraded" | "outage" | "no_data" | "unknown";

export type StatusSnapshot = {
  generated_at: string;
  window_seconds: number;
  overall: Level;
  providers: { name: string; status: Level; reason?: string; attempts: number; failures: number; failure_rate_pct: number; routes_open: number; routes_total: number }[];
  models: { name: string; status: Level; requests: number; errors: number; error_rate_pct: number }[];
  history: { days: string[]; providers: Record<string, { date: string; status: Level; uptime_pct: number; attempts: number }[]> };
  incidents: { provider: string; status: Level; started_at: string; ended_at: string | null; peak_failure_rate_pct: number }[];
};

/** Fetches the public status from the gateway (server side). null = unreachable or nothing published yet. */
export async function fetchStatus(): Promise<StatusSnapshot | null> {
  const base = process.env.GATEWAY_URL ?? "http://localhost:8086";
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/status.json`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const raw = (await res.json()) as Partial<StatusSnapshot>;
    // be strict about shape: older gateways sent null for empty lists, which would crash the page
    return { ...raw, providers: raw.providers ?? [], models: raw.models ?? [], incidents: raw.incidents ?? [], history: { days: raw.history?.days ?? [], providers: raw.history?.providers ?? {} } } as StatusSnapshot;
  } catch {
    return null;
  }
}
