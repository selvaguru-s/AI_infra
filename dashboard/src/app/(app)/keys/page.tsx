import { KeysView, type KeyRow, type ModelOption } from "@/components/keys-view";
import { requireCap } from "@/lib/data";
import { loadPickerModels } from "@/lib/catalog";
import { createClient } from "@/lib/supabase/server";

export default async function KeysPage() {
  const ctx = await requireCap("keys.manage");
  const supabase = await createClient();
  let keys: KeyRow[] = [];
  if (ctx.project) {
    const { data } = await supabase
      .from("api_keys")
      .select("id, name, prefix, environment, monthly_budget_usd, daily_budget_usd, rpm, tpm, allowed_models, ip_allowlist, default_tags, expires_at, revoked_at, created_at, last_used_at")
      .eq("project_id", ctx.project.id)
      .order("created_at", { ascending: false });
    keys = (data ?? []) as KeyRow[];
  }
  // callable models (chat and embeddings), plus the ones a key already allows, so editing a key never drops a saved choice
  const modelOptions: ModelOption[] = (await loadPickerModels(ctx.org.id, { chatOnly: false, keep: keys.flatMap((k) => k.allowed_models ?? []) })).map((m) => ({ public_name: m.id, display_name: m.name }));
  return (
    <KeysView
      orgId={ctx.org.id}
      project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null}
      keys={keys}
      models={modelOptions}
      gatewayUrl={process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://localhost:8086"}
    />
  );
}
