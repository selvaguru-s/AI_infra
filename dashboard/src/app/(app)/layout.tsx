import { Shell } from "@/components/shell";
import { getContext } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic"; // always per-user, never cached

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const ctx = await getContext();
  let firing = 0;
  if (can(ctx.role, "logs.view")) {
    const supabase = await createClient();
    const { count } = await supabase.from("alerts").select("id", { count: "exact", head: true }).eq("org_id", ctx.org.id).is("resolved_at", null);
    firing = count ?? 0;
  }
  return (
    <Shell
      email={ctx.user.email}
      role={ctx.role}
      orgs={ctx.orgs.map((o) => ({ id: o.id, name: o.name }))}
      orgId={ctx.org.id}
      projects={ctx.projects.map((p) => ({ id: p.id, name: p.name }))}
      projectId={ctx.project?.id ?? null}
      firingAlerts={firing}
    >
      {children}
    </Shell>
  );
}
