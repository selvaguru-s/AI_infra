import "server-only";
import { cache } from "react";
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
  firingAlerts: number; // unresolved alerts of the current org (0 for roles that cannot see alerts)
};

/**
 * Everything the shell needs, in one place. The org/project cookies are only a PREFERENCE: they are checked
 * against what the database lets this user see, so a forged cookie can never select a foreign org.
 *
 * Speed: each Supabase round trip costs ~1 s on a hosted project, so this is built to need as few as possible and is wrapped in
 * React `cache()` so the layout and the page (both call it) share ONE result per request. Memberships and invite-acceptance run in
 * parallel, and the project list and the firing-alert count run in parallel.
 */
export const getContext = cache(async (): Promise<AppContext> => {
  const supabase = await createClient();
  // The middleware has already validated this request's session with Supabase Auth; here the token is only verified locally.
  const { data: auth } = await supabase.auth.getClaims();
  const uid = auth?.claims?.sub;
  if (!uid) redirect("/login");
  const email = typeof auth?.claims?.email === "string" ? auth.claims.email : "";

  const loadMemberships = async () => {
    const { data } = await supabase.from("org_members").select("role, orgs(id, name)").eq("user_id", uid).order("created_at");
    return (data ?? []) as unknown as { role: string; orgs: { id: string; name: string } | null }[];
  };
  // Phase 4 P3a: a session that has not passed two-factor login yet is sent to /mfa when the user has an authenticator (enter
  // the code) or when one of their organizations requires it (set one up). The database hides such an organization's data
  // from this session anyway; this only explains it. Runs alongside the other queries, and not at all once the session is aal2.
  const aal2 = auth?.claims?.aal === "aal2";
  const mfaState = aal2 ? Promise.resolve(null) : supabase.rpc("my_mfa_state").then((r) => r.data as { has_factor?: boolean; required_by?: string[] } | null);
  // join any orgs that invited this (verified) email; a no-op for most requests, so it runs alongside the membership query
  const [{ data: joined }, first, mfa] = await Promise.all([supabase.rpc("accept_my_invites"), loadMemberships(), mfaState]);
  if (mfa?.has_factor) redirect("/mfa");
  if (mfa?.required_by?.length) redirect("/mfa");
  const joinedOrgs = typeof joined === "number" ? joined : 0;
  const rows = joinedOrgs > 0 ? await loadMemberships() : first;

  const orgs: OrgRef[] = [];
  for (const r of rows) {
    if (r.orgs && isRole(r.role)) orgs.push({ id: r.orgs.id, name: r.orgs.name, role: r.role });
  }
  if (orgs.length === 0) redirect("/orgs/new");

  const jar = await cookies();
  const org = orgs.find((o) => o.id === jar.get(ORG_COOKIE)?.value) ?? orgs[0];

  const [projRes, alertRes] = await Promise.all([
    can(org.role, "projects.view") ? supabase.from("projects").select("id, name, environment, created_at").eq("org_id", org.id).order("created_at") : null,
    can(org.role, "logs.view") ? supabase.from("alerts").select("id", { count: "exact", head: true }).eq("org_id", org.id).is("resolved_at", null) : null,
  ]);
  const projects = ((projRes?.data ?? []) as ProjectRef[]);
  const project = projects.find((p) => p.id === jar.get(PROJECT_COOKIE)?.value) ?? projects[0] ?? null;

  return { user: { id: uid, email }, orgs, org, role: org.role, projects, project, joinedOrgs, firingAlerts: alertRes?.count ?? 0 };
});

/** Page-level guard: send the user home if their role lacks the capability (the DB would refuse the data anyway). */
export async function requireCap(cap: Capability): Promise<AppContext> {
  const ctx = await getContext();
  if (!can(ctx.role, cap)) redirect("/");
  return ctx;
}
