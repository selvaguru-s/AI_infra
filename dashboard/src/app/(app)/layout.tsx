import { Shell } from "@/components/shell";
import { getContext } from "@/lib/data";

export const dynamic = "force-dynamic"; // always per-user, never cached

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const ctx = await getContext();
  return (
    <Shell
      email={ctx.user.email}
      role={ctx.role}
      orgs={ctx.orgs.map((o) => ({ id: o.id, name: o.name }))}
      orgId={ctx.org.id}
      projects={ctx.projects.map((p) => ({ id: p.id, name: p.name }))}
      projectId={ctx.project?.id ?? null}
      firingAlerts={ctx.firingAlerts}
    >
      {children}
    </Shell>
  );
}
