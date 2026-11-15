import { MembersView, type Invite, type Member } from "@/components/members-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function MembersPage() {
  const ctx = await requireCap("members.view");
  const supabase = await createClient();
  const { data: members } = await supabase.rpc("list_org_members", { p_org: ctx.org.id });
  let invites: Invite[] = [];
  if (can(ctx.role, "members.manage")) {
    const { data } = await supabase.from("org_invites").select("id, email, role, created_at, expires_at").eq("org_id", ctx.org.id).is("accepted_at", null).order("created_at", { ascending: false });
    invites = (data ?? []) as Invite[];
  }
  return <MembersView orgId={ctx.org.id} myId={ctx.user.id} myRole={ctx.role} members={(members ?? []) as Member[]} invites={invites} />;
}
