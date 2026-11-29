import { SetupView } from "@/components/setup-view";
import { getContext } from "@/lib/data";
import { loadSetup } from "@/lib/setup";
import { createClient } from "@/lib/supabase/server";

export default async function GetStartedPage() {
  const ctx = await getContext();
  const { keys, used, credit, projects } = await loadSetup(ctx, await createClient());
  return <SetupView role={ctx.role} projects={projects} keys={keys} used={used} credit={credit} />;
}
