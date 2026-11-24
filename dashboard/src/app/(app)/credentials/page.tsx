import { CredentialsView, type CredentialRow } from "@/components/credentials-view";
import { requireCap } from "@/lib/data";
import { loadProviders, providerNames } from "@/lib/providers";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function CredentialsPage() {
  const ctx = await requireCap("keys.manage");
  const supabase = await createClient();
  const { data: creds } = await supabase
    .from("provider_credentials")
    .select("id, provider, label, key_hint, base_url, created_at, validated_at, revoked_at")
    .eq("org_id", ctx.org.id)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });
  const { data: org } = await supabase.from("orgs").select("credential_mode, byok_fallback_to_platform").eq("id", ctx.org.id).single();
  return (
    <CredentialsView
      orgId={ctx.org.id}
      creds={(creds ?? []).map((c) => ({ ...c, region: null })) as CredentialRow[]}
      mode={(org?.credential_mode as string) ?? "platform"}
      fallback={!!org?.byok_fallback_to_platform}
      canChangeMode={can(ctx.role, "org.settings")}
      providerNames={providerNames(await loadProviders())}
    />
  );
}
