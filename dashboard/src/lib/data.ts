import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { can, isRole, type Capability, type Role } from "@/lib/roles";

export const ORG_COOKIE = "gw_org";
export const PROJECT_COOKIE = "gw_project";

export type OrgRef = { id: string; name: string; role: Role };
export type ProjectRef = { id: string; name: string; environment: string; created_at: string };

export type AppContext = {
  user: { id: string; email: string };
  orgs: OrgRef[];
  org: OrgRef;
  role: Role;
  projects: ProjectRef[];
  project: ProjectRef | null;
  joinedOrgs: number; // orgs joined through invites during this request
};

/**
 * Everything the shell needs, in one place. The org/project cookies are only a PREFERENCE: they are checked
 * against what the database lets this user see, so a forged cookie can never select a foreign org.
 */
export async function getContext(): Promise<AppContext> {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) redirect("/login");

  // join any orgs that invited this (verified) email; a no-op for most requests
  const { data: joined } = await supabase.rpc("accept_my_invites");

  const { data: rows } = await supabase
    .from("org_members")
    .select("role, orgs(id, name)")
    .eq("user_id", auth.user.id)
    .order("created_at");
  const orgs: OrgRef[] = [];
  for (const r of (rows ?? []) as unknown as { role: string; orgs: { id: string; name: string } | null }[]) {
    if (r.orgs && isRole(r.role)) orgs.push({ id: r.orgs.id, name: r.orgs.name, role: r.role });
  }
  if (orgs.length === 0) redirect("/orgs/new");

  const jar = await cookies();
  const org = orgs.find((o) => o.id === jar.get(ORG_COOKIE)?.value) ?? orgs[0];

  let projects: ProjectRef[] = [];
  if (can(org.role, "projects.view")) {
    const { data } = await supabase.from("projects").select("id, name, environment, created_at").eq("org_id", org.id).order("created_at");
    projects = (data ?? []) as ProjectRef[];
  }
  const project = projects.find((p) => p.id === jar.get(PROJECT_COOKIE)?.value) ?? projects[0] ?? null;

  return { user: { id: auth.user.id, email: auth.user.email ?? "" }, orgs, org, role: org.role, projects, project, joinedOrgs: typeof joined === "number" ? joined : 0 };
}

/** Page-level guard: send the user home if their role lacks the capability (the DB would refuse the data anyway). */
export async function requireCap(cap: Capability): Promise<AppContext> {
  const ctx = await getContext();
  if (!can(ctx.role, cap)) redirect("/");
  return ctx;
}
