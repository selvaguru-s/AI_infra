import type { Metadata } from "next";
import { StatusView } from "@/components/status-view";
import { fetchStatus } from "@/lib/status-types";

export const dynamic = "force-dynamic"; // always live
export const metadata: Metadata = { title: "AI Gateway status", description: "Live health of the AI Gateway and the model providers behind it." };

// PUBLIC page: no sign-in, no tenant data. Outside the (app) group on purpose, so it has no account shell.
export default async function StatusPage() {
  const snap = await fetchStatus();
  return <StatusView snap={snap} />;
}
